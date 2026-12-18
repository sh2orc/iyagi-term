import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 붙여넣기는 문자셋이 붙은 여러 줄을 보존하고 끝에 Enter를 추가하지 않는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  const pane = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(pane.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const input = pane.locator(".xterm-helper-textarea");
  await input.focus();
  await pane.locator(".xterm").evaluate(el => {
    const data = new DataTransfer();
    data.items.add("  첫째 줄\r\n\n둘째 줄  ", "text/plain;charset=utf-8");
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    el.dispatchEvent(event);
  });
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a")), { timeout: 1500 })
    .toBe("  첫째 줄\r\r둘째 줄  ");
  const notice = page.locator('.toast[role="status"]');
  await expect(notice).toHaveText("줄바꿈이 포함된 텍스트를 붙여넣었습니다. 셸에 따라 명령이 바로 실행될 수 있습니다.", { timeout: 1500 });
  await expect(input).toBeFocused();
});

test("원격 이미지 붙여넣기에서 빈 파일을 알리고 다시 붙여넣은 이미지만 업로드한다", async ({ page }) => {
  await prepare(page);
  const calls = await page.evaluateHandle(() => {
    const hosts = window.__mockHosts!;
    hosts.add("host-a", "Host A");
    const uploads: string[] = [];
    Object.assign(hosts.client("host-a"), {
      hostUploadBegin: async () => { uploads.push("begin"); return "image"; },
      hostUploadChunk: async () => { uploads.push("chunk"); },
      hostUploadEnd: async () => { uploads.push("end"); return "/tmp/retry.png"; },
    });
    return uploads;
  });
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  const pane = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(pane.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const paste = (empty: boolean) => pane.locator(".xterm").evaluate((el, empty) => {
    const data = new DataTransfer();
    const png = document.createElement("canvas").toDataURL().split(",")[1];
    data.items.add(new File(empty ? [] : [Uint8Array.from(atob(png), c => c.charCodeAt(0))], "image.png", { type: "image/png" }));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    el.dispatchEvent(event);
  }, empty);
  await paste(true);
  await expect(page.locator(".toast")).toContainText("클립보드를 읽을 수 없습니다", { timeout: 2000 });
  expect(await calls.jsonValue()).toEqual([]);
  await paste(false);
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("/tmp/retry.png");
  expect(await calls.jsonValue()).toEqual(["begin", "chunk", "end"]);
});

test("mixed remote panes isolate a disconnected host", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    window.__mockHosts!.add("host-a", "Host A");
    window.__mockHosts!.add("host-b", "Host B");
  });

  const select = page.locator(".shell-picker .host-select");
  const create = page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)");
  await select.selectOption("host-a");
  await expect(create).toContainText("bash");
  await create.click();
  const paneA = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(paneA.locator('.pane-body[data-phase="live"]')).toBeVisible();

  await select.selectOption("host-b");
  await expect(create).toContainText("bash");
  await create.click();
  const paneB = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host B" }) });
  await expect(paneB.locator('.pane-body[data-phase="live"]')).toBeVisible();

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", false));
  await expect(paneA.locator(".pane-owner")).toBeVisible({ timeout: 10000 });
  await expect(paneB.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect(paneB.locator(".pane-owner")).toHaveCount(0);
  await paneB.locator(".terminal-view").click();
  await page.keyboard.type("host-b-still-works");
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-b"))).toBe("host-b-still-works");
  expect(await page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("");
});

test("원격 세션이 끊기면 재연결을 안내하고 자동 복구 후 입력 가져오기를 허용한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  const pane = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(pane.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const status = pane.locator(".pane-owner");
  const take = status.getByRole("button", { name: "입력 가져오기" });

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", false));
  await expect(pane.locator('.pane-body[data-phase="replaying"]')).toBeVisible({ timeout: 10000 });
  await expect(status).toContainText("호스트에 다시 연결 중");
  await expect(pane.getByText("기록 재생 중…")).toHaveCount(0);
  await expect(take).toBeDisabled();

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", true));
  await expect(pane.locator('.pane-body[data-phase="live"]')).toBeVisible({ timeout: 15000 });
  await expect(take).toBeEnabled();
  await expect(status).not.toContainText("호스트에 다시 연결 중");
  await take.click();
  await expect(status).toHaveCount(0);
  await pane.locator(".terminal-view").click();
  await page.keyboard.type("back");
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("back");
});

test("원격 연결 실패 화면의 재시도는 자동 재시도 대기 중에도 즉시 다시 연결한다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  const pane = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  const live = pane.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const input = pane.getByRole("textbox", { name: "터미널 입력" });
  const received = () => page.evaluate(() => window.__mockHosts!.input("host-a"));
  await input.focus();
  await page.keyboard.type("echo pending");
  await expect.poll(received).toBe("echo pending");

  const probe = await page.evaluateHandle(() => {
    const hosts = window.__mockHosts!;
    const client = hosts.client("host-a");
    const reconnect = client.reconnectTransport!.bind(client);
    const snapshot = client.systemSnapshot.bind(client);
    const state = { attempts: 0, available: false, pause: false, outdated: false, release: () => {} };
    client.reconnectTransport = async () => {
      state.attempts++;
      if (state.pause) await new Promise<void>(resolve => { state.release = resolve; });
      if (state.outdated) throw Object.assign(new Error("protocol mismatch"), { code: "PROTOCOL_MISMATCH" });
      if (state.available) hosts.setConnected("host-a", true);
      await reconnect();
    };
    client.systemSnapshot = async () => {
      if (!(await client.transportStatus!()).controlAlive) throw new Error("transport closed");
      return snapshot();
    };
    hosts.setConnected("host-a", false);
    return state;
  });
  // 처음 다섯 번은 복구 배지만 표시하고 여섯 번째부터 실패 화면을 띄운다.
  for (const delay of [2000, 2000, 4000, 8000, 16000, 32000]) await page.clock.fastForward(delay);
  const retry = pane.getByRole("button", { name: "재시도", exact: true });
  await expect(retry).toBeVisible();
  const attempts = () => probe.evaluate(state => state.attempts);
  const beforeRetry = await attempts();
  const status = pane.locator(".pane-owner[role=status]");
  await expect(status).toContainText("연결 대기");
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleDescription("mock host disconnected");
  // 연결이 끊긴 동안 새 셸은 호스트 정보를 조회할 수 없어 복구 수단이 아니다.
  await expect(pane.getByRole("alert").getByRole("button")).toHaveText(["재시도", "닫기"]);
  await probe.evaluate(state => { state.pause = true; });
  // 대기 시간이 끝나 자동 재접속이 시작되면 이전 실패 화면을 걷는다.
  await page.clock.fastForward(60000);
  await expect.poll(attempts).toBe(beforeRetry + 1);
  await expect(status).toContainText("호스트에 다시 연결 중");
  await expect(pane.getByRole("alert")).toHaveCount(0);
  await expect(status.getByRole("button", { name: "입력 가져오기" })).toBeDisabled();
  await probe.evaluate(state => state.release());
  await expect(pane.getByRole("alert")).toContainText("mock host disconnected");
  await expect(status).toContainText("연결 대기");
  await expect(retry).toBeFocused();

  const automatic = await attempts();
  await page.keyboard.down("Enter");
  await expect.poll(attempts, { timeout: 2000 }).toBe(automatic + 1);
  await expect(status).toContainText("호스트에 다시 연결 중");
  await expect(pane.getByRole("alert")).toHaveCount(0);
  await probe.evaluate(state => { state.pause = false; state.outdated = true; state.release(); });
  const guidance = "호스트의 IYAGI 버전이 맞지 않습니다. 호스트의 IYAGI를 업데이트해 주세요.";
  await expect(pane.getByRole("alert")).toContainText(guidance);
  await expect(retry).toHaveAccessibleDescription(guidance);
  await expect(status).toContainText("연결 대기");
  await expect(retry).toBeFocused();
  // 실패 후 같은 키가 반복돼도 새 재시도 요청이 아니다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await attempts()).toBe(automatic + 1);
  await expect(retry).toBeFocused();

  await probe.evaluate(state => { state.outdated = false; state.available = true; });
  await page.keyboard.press("Space");
  await expect.poll(attempts, { timeout: 2000 }).toBe(automatic + 2);
  await expect(live).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "입력 가져오기" })).toBeEnabled();
  await expect(input).toBeFocused();
  expect(await received()).toBe("echo pending");
  await status.getByRole("button", { name: "입력 가져오기" }).press("Enter");
  await expect(status).toHaveCount(0);
  await expect(input).toBeFocused();
  await page.keyboard.type("!");
  await expect.poll(received).toBe("echo pending!");
});

test("좁은 분할 창에서 긴 입력 소유자 ID가 표시돼도 입력을 가져올 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 700 });
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const divider = page.getByRole("separator", { name: /^좌우 분할선/ });
  for (let i = 0; i < 3; i++) await divider.press("Shift+ArrowRight");
  const owner = "desktop-" + "a".repeat(48);
  await page.evaluate(async viewId => {
    const client = window.__mockHosts!.client("host-a");
    const { workloads } = await client.systemSnapshot();
    const session = workloads.find(workload => workload.session_id)!;
    await client.sessionAttach({ session_id: session.session_id!, view_id: viewId, access: "writer" });
  }, owner);
  const notice = page.locator(".pane-owner");
  await expect(notice).toContainText(owner);
  await expect.poll(() => page.locator(".terminal-pane").last().evaluate(el => Math.round(el.getBoundingClientRect().width))).toBe(240);
  const take = notice.getByRole("button", { name: "입력 가져오기" });
  expect(await notice.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(take).toBeInViewport({ ratio: 1 });
  await take.click();
  await expect(notice).toHaveCount(0);
});
