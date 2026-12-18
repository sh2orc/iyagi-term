import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

async function openRegisteredHost(page: Page) {
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockHosts!.add("ab".repeat(32), "Build");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  return page.locator(".host-row");
}

test("호스트 이름을 조합하는 동안 Enter와 Esc로 설정 입력 칸을 벗어나지 않는다", async ({ page }) => {
  const row = await openRegisteredHost(page);
  const name = row.getByRole("textbox", { name: "Build의 표시 이름" });
  await name.fill("빌ㄷ");
  await name.evaluate(input => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  for (const key of ["Enter", "Escape"]) {
    await page.keyboard.press(key);
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("빌ㄷ");
  }
  await name.evaluate(input => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await name.fill("Build");
  await name.press("Enter");
  await expect(name).not.toBeFocused();
});

test("호스트 진단은 응답과 채널 상태를 구분하고 끊긴 채널을 다시 확인한다", async ({ page }) => {
  const row = await openRegisteredHost(page);
  await row.getByRole("button", { name: /연결 진단/ }).click();
  await expect(row.locator(".host-probe")).toContainText("데몬이 응답했습니다.");
  await page.evaluate(() => window.__mockHosts!.setConnected("ab".repeat(32), false));
  await row.getByRole("button", { name: /연결 진단/ }).click();
  await expect(row.locator(".host-probe")).toContainText("터미널 연결이 일부 끊어졌습니다.");
  await page.evaluate(() => window.__mockHosts!.setConnected("ab".repeat(32), true));
  await row.getByRole("button", { name: "다시 연결" }).click();
  await expect(row.locator(".host-probe")).toContainText("데몬이 응답했습니다.");
});

test("수신 주소를 직접 입력해 원격 접속 켜기에 실패해도 키보드로 다시 시도한다", async ({ page, browserName }) => {
  await prepare(page);
  const calls: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.exposeFunction("recordEnable", async (addr: string) => {
    calls.push(addr);
    if (calls.length === 1) await pending;
    return calls.length;
  });
  await page.evaluate(async () => {
    let address = "";
    const status = () => ({
      enabled: !!address, host_id: "ab".repeat(32), host_name: "server", listen: address,
      listener: address ? { state: "open", address } : { state: "stopped" }, connected_devices: [],
    });
    Object.assign(window.__mockDaemon!.client, {
      remoteStatus: async () => status(),
      remoteDevices: async () => [],
      remoteEnable: async (addr: string) => {
        if (await (window as any).recordEnable(addr) === 1) {
          throw new Error("offline");
        }
        address = addr;
        return status();
      },
    });
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const card = page.locator(".host-invite");
  const enable = card.getByRole("button", { name: "원격 접속 켜기" });
  await expect(enable).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await enable.focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(card.locator(".host-network summary")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const input = card.getByRole("textbox", { name: /수신 주소/ });
  await expect(input).toBeFocused();
  const addr = "100.100.10.8:48100";
  await page.keyboard.type(addr);
  for (let i = 0; i < 3; i++) await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(enable).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(enable).toBeDisabled();
  await page.keyboard.press("Enter");
  release();
  await expect(card.getByRole("alert")).toContainText("offline");
  await expect(input).toHaveValue(addr);
  await expect(enable).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "초대 코드 발급" })).toBeVisible();
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(input).toHaveValue(addr);
  expect(calls).toEqual([addr, addr]);
});

for (const width of [1280, 320]) {
  test(`수신 주소 편집 중 원격 접속 끄기 실패 후 키보드로 재시도한다 (${width})`, async ({ page, browserName }) => {
    await prepare(page);
    const calls = await page.evaluateHandle(async () => {
      const state = { attempts: 0, enabled: true, fail: () => {} };
      const status = () => ({
        enabled: state.enabled, host_id: "ab".repeat(32), host_name: "server", listen: "100.100.10.7:48100",
        listener: state.enabled ? { state: "bind_failed", reason: "in use" } : { state: "stopped" },
        connected_devices: [],
      });
      Object.assign(window.__mockDaemon!.client, {
        remoteStatus: async () => status(),
        remoteDevices: async () => [],
        remoteEnable: async () => status(),
        remoteDisable: async () => {
          if (++state.attempts === 1) {
            await new Promise<void>(resolve => { state.fail = resolve; });
            throw new Error("offline");
          }
          state.enabled = false;
          return status();
        },
      });
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      useWorkbenchStore.getState().openSettings("hosts");
      return state;
    });
    const card = page.locator(".host-invite");
    const disable = card.getByRole("button", { name: "원격 접속 끄기" });
    await expect(disable).toBeEnabled();
    await page.setViewportSize({ width, height: width === 320 ? 667 : 800 });
    await card.locator(".host-network summary").press("Enter");
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    const input = card.getByRole("textbox", { name: /수신 주소/ });
    await expect(input).toBeFocused();
    const addr = "100.100.10.8:48100";
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(addr);
    for (let i = 0; i < 3; i++) await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
    await expect(disable).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(disable).toBeDisabled();
    await expect(disable).toBeFocused();
    await page.keyboard.press("Enter");
    await calls.evaluate(state => state.fail());
    await expect(card.getByRole("alert")).toContainText("offline");
    await expect(input).toHaveValue(addr);
    await expect(disable).toBeFocused();
    await page.keyboard.press("Enter");
    const enable = card.getByRole("button", { name: "원격 접속 켜기" });
    await expect(enable).toBeEnabled();
    await expect(card.getByRole("alert")).toHaveCount(0);
    await expect(input).toHaveValue(addr);
    expect(await calls.evaluate(state => state.attempts)).toBe(2);
  });
}

test("실제 데몬의 QR을 PNG로 읽고, 자기 초대를 거절하고, 취소를 반영한다", async ({ page }) => {
  test.skip(!process.env.IYAGI_TEST_DAEMON, "requires the isolated test daemon");
  test.setTimeout(45000);
  const dir = await mkdtemp(join(tmpdir(), "iyagi-qr-"));
  const child = startTestDaemon(dir);
  const closed = once(child, "close");
  try {
    await expect.poll(async () => {
      try { return (await rpc(dir, "remote.status", {})).result.enabled; }
      catch { return undefined; }
    }, { timeout: 15000 }).toBe(false);
    await rpc(dir, "remote.enable", { listen: "127.0.0.1:0" });
    await expect.poll(async () => (await rpc(dir, "remote.status", {})).result.listener.state).toBe("open");
    await prepare(page);
    await page.exposeFunction("hostRpc", async (method: string, expires?: number) => {
      if (!["remote.status", "remote.pair_begin", "remote.pair_cancel"].includes(method)) throw new Error("unexpected method");
      return (await rpc(dir, method, { expires_at_ms: expires })).result;
    });
    await page.evaluate(async () => {
      const call = (window as any).hostRpc;
      Object.assign(window.__mockDaemon!.client, {
        remoteStatus: () => call("remote.status"),
        remotePairBegin: () => call("remote.pair_begin"),
        remotePairCancel: (expires: number) => call("remote.pair_cancel", expires),
      });
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      useWorkbenchStore.getState().openSettings("hosts");
    });
    await page.getByRole("button", { name: "초대 코드 발급" }).click();
    const qr = page.locator(".pairing-offer canvas");
    await expect(qr).toBeVisible();
    const png = await qr.screenshot();
    await page.locator('.host-join input[type="file"]').first().setInputFiles({ name: "qr.png", mimeType: "image/png", buffer: png });
    await expect(page.locator(".host-join [role=alert]")).toContainText("이 컴퓨터에서 발급한 초대");
    await page.getByRole("button", { name: "초대 취소" }).click();
    await expect(qr).toHaveCount(0);
    expect((await rpc(dir, "remote.status", {})).result.pairing_expires_at_ms).toBeNull();
    await page.setViewportSize({ width: 390, height: 800 });
    const upload = page.locator('.host-join input[type="file"]').first();
    await page.getByRole("button", { name: "호스트 관리", exact: true }).click();
    await upload.setInputFiles({ name: "qr.png", mimeType: "image/png", buffer: png });
    await expect(page.locator(".host-preview")).toContainText("127.0.0.1:");
    await expect(page.getByRole("button", { name: "이 호스트에 연결" })).toBeVisible();
    expect(await page.locator(".hosts-panel").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

test("초대 재발급 실패 후 이전 초대와 입력을 유지하고 Enter로 다시 발급한다", async ({ page }) => {
  await prepare(page);
  const probe = await page.evaluateHandle(async () => {
    const state = { calls: 0, fail: () => {}, expires: null as number | null };
    const host_id = "ab".repeat(32);
    const listen = "100.100.10.7:48100";
    Object.assign(window.__mockDaemon!.client, {
      remoteStatus: async () => ({
        enabled: true, host_id, host_name: "server", listen,
        listener: { state: "open", address: listen }, pairing_expires_at_ms: state.expires, connected_devices: [],
      }),
      remoteDevices: async () => [],
      remotePairBegin: async () => {
        if (++state.calls === 2) {
          await new Promise<void>(resolve => { state.fail = resolve; });
          throw new Error("offline");
        }
        state.expires = Date.now() + 300000;
        return { code: state.calls === 1 ? "ABCDE234" : "FGHIJ567", host_id, listen, expires_at_ms: state.expires };
      },
    });
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
    return state;
  });
  const card = page.locator(".host-invite");
  const draft = page.locator(".host-invite-field input");
  const offer = card.locator(".pairing-offer");
  const reissue = card.getByRole("button", { name: "새 코드 발급" });
  await draft.fill("IYAGI1/draft");
  await card.getByRole("button", { name: "초대 코드 발급" }).press("Enter");
  await expect(offer).toContainText("ABCDE234");
  await reissue.press("Enter");
  await expect(reissue).toBeDisabled();
  await page.keyboard.press("Enter");
  await probe.evaluate(s => s.fail());
  await expect(card.getByRole("alert")).toContainText("초대 코드를 받지 못했습니다");
  await expect(offer).toContainText("ABCDE234");
  await expect(draft).toHaveValue("IYAGI1/draft");
  expect(await probe.evaluate(s => s.calls)).toBe(2);
  await expect(reissue).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(offer).toContainText("FGHIJ567");
  await expect(offer).not.toContainText("ABCDE234");
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(draft).toHaveValue("IYAGI1/draft");
  expect(await probe.evaluate(s => s.calls)).toBe(3);
});

test("QR 준비 후에만 이미지 복사를 허용하고 거부되면 같은 초대를 키보드로 다시 복사한다", async ({ page, browserName }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(/qrcode[._]+react[^/]*\.js/, async route => {
    await pending;
    await route.continue();
  });
  await prepare(page);
  const writes = await page.evaluateHandle(async () => {
    const host_id = "ab".repeat(32);
    const listen = "100.100.10.7:48100";
    let expires: number | null = null;
    const sizes: number[] = [];
    Object.defineProperty(navigator, "clipboard", { value: {
      async write([item]: ClipboardItem[]) {
        sizes.push((await item.getType("image/png")).size);
        if (sizes.length === 1) throw new DOMException("denied", "NotAllowedError");
      },
    } });
    Object.assign(window.__mockDaemon!.client, {
      remoteStatus: async () => ({
        enabled: true, host_id, host_name: "server", listen,
        listener: { state: "open", address: listen }, pairing_expires_at_ms: expires, connected_devices: [],
      }),
      remoteDevices: async () => [],
      remotePairBegin: async () => ({ code: "ABCDE234", host_id, listen, expires_at_ms: (expires = Date.now() + 300000) }),
    });
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
    return sizes;
  });
  const offer = page.locator(".pairing-offer");
  const copy = offer.getByRole("button", { name: "QR 이미지 복사", exact: true });
  try {
    await page.getByRole("button", { name: "초대 코드 발급", exact: true }).press("Enter");
    await expect(copy).toBeVisible();
    await expect(offer.locator("canvas")).toHaveCount(0);
    await expect(offer.getByRole("button", { name: "초대 코드 복사" })).toBeEnabled();
    await expect(copy).toBeDisabled();
  } finally {
    release();
  }
  await expect(offer.getByRole("img")).toBeVisible();
  await expect(copy).toBeEnabled();
  await offer.getByRole("button", { name: "초대 코드 복사" }).focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(offer.getByRole("alert")).toContainText("이미지를 복사하지 못했습니다");
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(offer.getByRole("button", { name: "QR 이미지 복사 완료" })).toBeFocused();
  await expect(offer.getByRole("alert")).toHaveCount(0);
  await expect(offer).toContainText("ABCDE234");
  const sizes = await writes.jsonValue();
  expect(sizes).toHaveLength(2);
  expect(sizes[0]).toBeGreaterThan(0);
  expect(sizes[1]).toBe(sizes[0]);
});
