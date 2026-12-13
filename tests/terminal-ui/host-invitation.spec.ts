import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../mission-ui/helpers";
import { rpc, startTestDaemon } from "./daemonRpc";

test("호스트 진단은 응답과 채널 상태를 구분하고 끊긴 채널을 다시 확인한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    window.__mockHosts!.add("ab".repeat(32), "Build");
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    useWorkbenchStore.getState().openSettings("hosts");
  });
  const row = page.locator(".host-row");
  await row.getByRole("button", { name: /연결 진단/ }).click();
  await expect(row.locator(".host-probe")).toContainText("데몬이 응답했습니다.");
  await page.evaluate(() => window.__mockHosts!.setConnected("ab".repeat(32), false));
  await row.getByRole("button", { name: /연결 진단/ }).click();
  await expect(row.locator(".host-probe")).toContainText("터미널 연결이 일부 끊어졌습니다.");
  await page.evaluate(() => window.__mockHosts!.setConnected("ab".repeat(32), true));
  await row.getByRole("button", { name: "다시 연결" }).click();
  await expect(row.locator(".host-probe")).toContainText("데몬이 응답했습니다.");
});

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
