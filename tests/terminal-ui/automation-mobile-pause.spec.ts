import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

for (const language of ["ko", "en"] as const) {
  test(`긴 AI 지시를 읽는 중에도 화면을 움직이지 않고 모두 멈춘다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 601, height: 360 });
    await prepare(page);
    const actions = await page.evaluateHandle(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
      const rules = ["review", "writing", "paused"].map((name, index) => ({
        rule_id: name, status: index === 2 ? "paused" : "active", ended_reason: null,
        created_at_ms: index, updated_at_ms: index,
        spec: { name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
          text: "", writer: { goal: "검토" }, protected: true, submit: true, pause_on_user_input: true },
        targets: [{ session_id: "session", fires: 0, ...(index === 0
          ? { phase: "paused", reason_code: "ai-approval", review_id: "proposal", review_status: "pending",
              pending_text: "변경 내용을 확인하세요.\n".repeat(40) }
          : { phase: "watching", reason_code: "ai-writing", in_flight: true }) }],
      }));
      const calls: string[] = [];
      Object.assign(window.__mockDaemon!.client, {
        automationList: async () => structuredClone({ rules, history: [] }),
        automationUpdate: async ({ rule_id, action }: { rule_id: string; action: string }) => {
          calls.push(rule_id + "/" + action);
          const rule = rules.find(item => item.rule_id === rule_id)!;
          if (action === "pause") rule.status = "paused";
          return structuredClone(rule);
        },
      });
      return calls;
    }, language);
    await page.locator(".automation-button").tap();
    const header = page.locator(".automation-header");
    const pause = page.getByRole("button", { name: language === "ko" ? "모두 멈춤 (2)" : "Pause all (2)" });
    const jump = header.locator(".automation-review-jump");
    await expect(pause).toHaveCount(1);
    await expect(pause).toBeInViewport({ ratio: 1 });
    await jump.tap();
    await expect(page.locator("[data-pending-review]")).toBeFocused();
    for (const width of [601, 900, 901, 640]) {
      await page.setViewportSize({ width, height: 400 });
      const scroller = page.locator(width > 900 ? ".automation-side" : ".automation-body");
      await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(pause).toBeInViewport({ ratio: 1 });
      expect(await header.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      const bounds = (await pause.boundingBox())!;
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(bounds.width).toBeGreaterThanOrEqual(44);
      expect(bounds.y).toBe((await jump.boundingBox())!.y);
      expect(await pause.evaluate(el => {
        const b = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      })).toBe(true);
    }
    const box = (await pause.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(pause).toHaveCount(0);
    await expect(page.locator(".automation-rule.status-paused")).toHaveCount(3);
    await expect(page.locator(".automation-side input[type=search]")).not.toBeFocused();
    expect(await actions.jsonValue()).toEqual(["review/pause", "writing/pause"]);
  });
}
