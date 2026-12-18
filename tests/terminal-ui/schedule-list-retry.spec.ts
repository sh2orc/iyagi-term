import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

for (const move of [false, true]) {
  test(`예약 목록 재조회 성공 후 ${move ? "편집 중인 입력란에 초점을 유지한다" : "예약 제목으로 초점을 옮긴다"}`, async ({ page, browserName }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const mock = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      let recover = false;
      let attempts = 0;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      client.scheduleListPage = async () => {
        if (!recover) throw new Error("offline");
        attempts++;
        await pending;
        return {
          paginationSupported: true, nextCursor: null,
          items: [{ schedule_id: "scheduled", session_id: "session", command: "기존 예약",
            created_at_ms: Date.now(), fire_at_ms: Date.now() + 600000, status: "pending", attempts: 0 }],
        };
      };
      return { recover: () => { recover = true; }, release, attempts: () => attempts };
    });
    await page.locator(".automation-button").press("Enter");
    const form = page.locator(".automation-form");
    await expect(form).toBeVisible();
    await page.setViewportSize({ width: 320, height: 667 });
    await form.locator('input[name="automation-trigger"][value="once"]').press("Space");
    await form.locator("#automation-once ~ .automation-presets").getByText("+1시간", { exact: true }).press("Enter");
    const time = form.locator("#automation-once");
    const picked = await time.inputValue();
    expect(picked).not.toBe("");
    const draft = form.locator("#automation-text");
    await draft.focus();
    await page.keyboard.type("draft text");
    const side = page.locator(".automation-side");
    const session = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
    async function checkLive(role: "alert" | "status", text: string) {
      if (!session) return;
      const { nodes } = await session.send("Accessibility.getFullAXTree");
      const region = nodes.find(node => node.role?.value === role &&
        nodes.some(child => child.parentId === node.nodeId && child.name?.value?.includes(text)));
      expect(region?.properties).toContainEqual(expect.objectContaining({
        name: "live", value: expect.objectContaining({ value: role === "alert" ? "assertive" : "polite" }),
      }));
      return region?.backendDOMNodeId;
    }
    await expect(side.getByRole("alert").filter({ hasText: "예약 목록을 불러오지 못했습니다" })).toBeVisible();
    await checkLive("alert", "예약 목록을 불러오지 못했습니다");
    const retry = side.getByRole("button", { name: "다시 불러오기", exact: true });
    await retry.focus();
    await mock.evaluate(m => m.recover());
    await page.keyboard.press("Enter");
    await expect(retry).toBeDisabled();
    await expect(side.getByRole("status").filter({ hasText: "예약 목록을 불러오는 중" })).toBeVisible();
    const loadingRegion = await checkLive("status", "예약 목록을 불러오는 중");
    await page.keyboard.press("Enter");
    await expect(retry).toBeFocused();
    expect(await mock.evaluate(m => m.attempts())).toBe(1);
    if (move) await draft.focus();
    await mock.evaluate(m => m.release());
    await expect(side.locator(".automation-once-command")).toHaveText("기존 예약");
    const count = "현재 목록에서 대기 또는 실행 중인 예약 1건";
    await expect(side.getByRole("status").filter({ hasText: count })).toHaveText(count);
    if (session) {
      expect(loadingRegion).toBeDefined();
      expect(await checkLive("status", count)).toBe(loadingRegion);
      await session.detach();
    }
    await expect(retry).toHaveCount(0);
    await expect(draft).toHaveValue("draft text");
    await expect(time).toHaveValue(picked);
    const target = move ? draft : side.getByRole("heading", { name: "예약(한 번)", exact: true });
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
  });
}
