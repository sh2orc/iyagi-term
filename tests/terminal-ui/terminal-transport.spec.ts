import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("상태 조회만 실패하면 연결 해제로 단정하지 않고 같은 세션에 입력을 계속 전달한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const editor = page.locator(".pane-body").getByRole("textbox", { name: "터미널 입력", exact: true });
  await expect(editor).toHaveCount(1);
  await expect(editor).toBeFocused();
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const input = client.sessionInput.bind(client);
    const state = { checks: 0, fail: false, reconnects: 0, received: "", epochs: new Set<string>() };
    client.transportStatus = async () => {
      state.checks++;
      if (state.fail) throw new Error("status timeout");
      return { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
    };
    client.reconnectTransport = async () => { state.reconnects++; };
    client.sessionInput = async params => {
      const result = await input(params);
      state.epochs.add(params.session_id + ":" + params.epoch);
      state.received += atob(params.data_b64);
      return result;
    };
    return state;
  });
  const received = () => probe.evaluate(state => state.received);
  await expect.poll(() => probe.evaluate(state => state.checks)).toBeGreaterThan(0);
  await page.keyboard.type("a");
  await expect.poll(received).toBe("a");
  await probe.evaluate(state => { state.fail = true; });

  const badge = page.locator(".pane-state");
  const announcement = page.locator(".pane-detached-announcement");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText("연결 상태 확인 실패");
  await expect(announcement).toContainText("연결 상태 확인 실패");
  await expect(editor).toBeFocused();
  await page.keyboard.type("b");
  await expect.poll(received).toBe("ab");

  await probe.evaluate(state => { state.fail = false; });
  await expect(live).toHaveCount(1);
  await expect(badge).toHaveCount(0);
  await expect(announcement).toHaveText("");
  await expect(editor).toBeFocused();
  await page.keyboard.type("c");
  await expect.poll(received).toBe("abc");
  expect(await probe.evaluate(state => [state.epochs.size, state.reconnects])).toEqual([1, 0]);
});

test("연결 복구와 세션 재부착 중 입력한 키를 같은 세션에 순서대로 한 번씩 전달한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await expect(page.locator(".pane-body .xterm-helper-textarea:focus")).toHaveCount(1);
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const input = client.sessionInput.bind(client);
    const attach = client.sessionAttach.bind(client);
    const state = { connected: true, reconnecting: false, attaching: false, received: "", sessions: new Set<string>() };
    client.transportStatus = async () => ({
      controlAlive: state.connected, dataAlive: true, generation: state.reconnecting ? 2 : 1, daemonOutdated: false,
    });
    client.reconnectTransport = async () => {
      state.reconnecting = true;
      await new Promise<void>(resolve => window.addEventListener("release-transport", () => resolve(), { once: true }));
      state.connected = true;
    };
    client.sessionAttach = async params => {
      state.attaching = true;
      await new Promise<void>(resolve => window.addEventListener("release-attach", () => resolve(), { once: true }));
      return attach(params);
    };
    client.sessionInput = async params => {
      if (!state.connected) throw Object.assign(new Error("transport closed"), { code: "DAEMON_UNAVAILABLE" });
      const result = await input(params);
      state.sessions.add(params.session_id);
      state.received += atob(params.data_b64);
      return result;
    };
    return state;
  });
  const received = () => probe.evaluate(state => state.received);
  await page.keyboard.type("a");
  await expect.poll(received).toBe("a");
  await probe.evaluate(state => { state.connected = false; });
  await expect.poll(() => probe.evaluate(state => state.reconnecting)).toBe(true);
  await page.keyboard.type("b");
  await expect.poll(() => page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    return focusedLeafId && panes[focusedLeafId]?.heldInput;
  })).toBe(true);
  const held = page.locator(".pane-body").getByRole("status").filter({ hasText: "입력 보관 중" });
  await expect(held).toBeVisible();
  await expect(page.locator(".pane-body .xterm-helper-textarea")).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("release-transport")));
  await expect.poll(() => probe.evaluate(state => state.attaching)).toBe(true);
  await page.keyboard.type("c");
  await expect(held).toBeVisible();
  expect(await received()).toBe("a");
  await page.evaluate(() => window.dispatchEvent(new Event("release-attach")));
  await expect.poll(received).toBe("abc");
  await expect(held).toHaveCount(0);
  await page.keyboard.type("d");
  await expect.poll(received).toBe("abcd");
  expect(await probe.evaluate(state => state.sessions.size)).toBe(1);
});

test("보관한 키 전달 중 재단절되면 미전송 키만 다음 연결에서 먼저 전달한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  await expect(page.locator(".pane-body .xterm-helper-textarea:focus")).toHaveCount(1);
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const input = client.sessionInput.bind(client);
    const state = { connected: true, round: 0, attempted: "", received: "", sessions: new Set<string>() };
    const wait = (name: string) => new Promise<void>(resolve =>
      window.addEventListener(name, () => resolve(), { once: true }));
    client.transportStatus = async () => ({
      controlAlive: state.connected, dataAlive: true, generation: state.round + 1, daemonOutdated: false,
    });
    client.reconnectTransport = async () => {
      await wait("resume-" + ++state.round);
      state.connected = true;
    };
    client.sessionInput = async params => {
      const key = atob(params.data_b64);
      state.attempted += key;
      if (!state.connected) throw Object.assign(new Error("transport closed"), { code: "DAEMON_UNAVAILABLE" });
      const result = await input(params);
      state.sessions.add(params.session_id);
      state.received += key;
      if (key === "b") {
        // b는 이미 전달됐지만 응답이 돌아오기 전에 연결이 다시 끊긴다.
        state.connected = false;
        await wait("ack-b");
      }
      return result;
    };
    return state;
  });
  const received = () => probe.evaluate(state => state.received);
  const round = () => probe.evaluate(state => state.round);
  await page.keyboard.type("a");
  await expect.poll(received).toBe("a");
  await probe.evaluate(state => { state.connected = false; });
  await expect.poll(round, { timeout: 9000 }).toBe(1);
  await page.keyboard.type("bc");
  await page.evaluate(() => window.dispatchEvent(new Event("resume-1")));
  await expect.poll(received).toBe("ab");
  await expect.poll(round, { timeout: 9000 }).toBe(2);
  await page.keyboard.type("d");
  await page.evaluate(() => window.dispatchEvent(new Event("ack-b")));
  await page.evaluate(() => window.dispatchEvent(new Event("resume-2")));
  await expect.poll(received).toBe("abcd");
  await page.keyboard.type("e");
  await expect.poll(received).toBe("abcde");
  expect(await probe.evaluate(state => [state.attempted, state.sessions.size])).toEqual(["abcde", 1]);
});

test("연결 복구 중에는 기록 재생과 구분해 안내하고 수동 재시도 뒤 안내를 걷는다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  const pane = page.locator(".pane-body");
  await expect(pane).toHaveAttribute("data-phase", "live");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const state = { connected: false, attempts: 0, available: false };
    client.transportStatus = async () => ({
      controlAlive: state.connected, dataAlive: true, generation: state.connected ? 2 : 1, daemonOutdated: false,
    });
    client.reconnectTransport = async () => {
      state.attempts++;
      if (!state.available) throw new Error(state.attempts === 7 ? "connection refused" : "mock offline");
      state.connected = true;
    };
    return state;
  });
  await page.clock.fastForward(3000);
  await expect(pane.locator('.pane-overlay[role="status"]')).toContainText("다시 연결 중");
  for (const delay of [3000, 5000, 9000, 17000, 33000]) {
    await page.clock.fastForward(delay);
  }
  const retry = pane.getByRole("button", { name: "재시도" });
  await expect(retry).toHaveAccessibleDescription("세션에 연결하지 못했습니다: mock offline");
  await retry.press("Enter");
  await expect(pane.getByRole("alert")).toContainText("connection refused");
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleDescription("세션에 연결하지 못했습니다: connection refused");
  expect(await probe.evaluate(state => state.attempts)).toBe(7);
  await probe.evaluate(state => { state.available = true; });
  await retry.press("Enter");
  await expect(pane).toHaveAttribute("data-phase", "live");
  await expect(pane.locator(".pane-overlay")).toHaveCount(0);
  await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await probe.evaluate(state => state.attempts)).toBe(8);
});
