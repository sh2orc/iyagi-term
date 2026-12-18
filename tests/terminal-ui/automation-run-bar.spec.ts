import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ isMobile: true, hasTouch: true });

for (const language of ["ko", "en"] as const) {
  test(`좁은 화면에서 스크롤·검색과 무관하게 선택한 AI 규칙을 검토로 전환하고 중단한다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    const calls = await page.evaluateHandle(async language => {
      const path = "/src/i18n/index.ts";
      (await import(path)).useI18nStore.setState({ language });
      const rules = ["first", "second"].map(id => ({
        rule_id: id, rule_revision: id + "-rev", status: "active", created_at_ms: 1, updated_at_ms: 1,
        spec: { name: id + " " + "long-title".repeat(30), target: { kind: "all" },
          trigger: { kind: "idle", quiet_ms: 300_000 }, writer: { goal: "review" }, text: "", submit: true, pause_on_user_input: true },
        targets: [{ session_id: id, phase: "watching", reason_code: "ai-writing", in_flight: true, fires: 0 }],
      }));
      const actions: unknown[] = [];
      Object.assign(window.__mockDaemon!.client, {
        automationList: async () => structuredClone({ rules, history: [] }),
        automationUpdate: async (params: { action: string; rule_id: string }) => {
          actions.push(params);
          const rule = rules.find(r => r.rule_id === params.rule_id)!;
          rule.status = "paused";
          if (params.action === "pause") {
            rule.targets[0].in_flight = false;
            rule.targets[0].reason_code = "ai-cancelled";
          } else {
            rule.targets[0].reason_code = "ai-review-writing";
            rules.reverse();
          }
          return structuredClone(rule);
        },
      });
      return actions;
    }, language);
    await page.locator(".automation-button").tap();
    const bar = page.locator(".automation-run-bar");
    const body = page.locator(".automation-body");
    const review = bar.getByRole("button", { name: language === "ko" ? /^초안만 받기/ : /^Draft only/ });
    const stop = bar.locator(".automation-run-stop");
    await expect(review).toBeVisible();
    for (const theme of ["dark", "light"]) {
      const ratios = await bar.evaluate((panel, theme) => {
        const root = document.documentElement;
        const previous = root.dataset.theme;
        root.dataset.theme = theme;
        const luminance = (color: string) => {
          const [r, g, b] = color.match(/[\d.]+/g)!.map(channel => {
            const v = Number(channel) / 255;
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const background = luminance(getComputedStyle(panel).backgroundColor);
        const controls = Array.from(panel.querySelectorAll("select, button"), el => {
          const style = getComputedStyle(el);
          const fill = luminance(style.backgroundColor);
          const border = luminance(style.borderTopColor);
          return {
            text: contrast(luminance(style.color), fill),
            edge: Math.min(contrast(border, background), contrast(border, fill)),
          };
        });
        if (previous === undefined) delete root.dataset.theme;
        else root.dataset.theme = previous;
        return controls;
      }, theme);
      expect(ratios).toHaveLength(3);
      for (const { text, edge } of ratios) {
        expect(text, theme).toBeGreaterThanOrEqual(4.5);
        expect(edge, theme).toBeGreaterThanOrEqual(3);
      }
    }
    await bar.getByRole("combobox").selectOption("second");
    const search = page.locator('.automation-side input[type="search"]').first();
    await search.fill("first");
    await expect(page.locator(".automation-rule")).toHaveCount(1);
    for (const [width, height] of [[901, 400], [900, 400], [601, 360], [320, 568], [390, 844]]) {
      await page.setViewportSize({ width, height });
      if (width > 900) {
        await expect(bar).toBeHidden();
        continue;
      }
      await expect(bar.getByRole("status")).toContainText("second");
      for (const fraction of [0, 0.5, 1]) {
        await body.evaluate((el, fraction) => { el.scrollTop = fraction * el.scrollHeight; }, fraction);
        await expect(bar).toBeInViewport({ ratio: 1 });
        expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        for (const control of [review, stop, bar.getByRole("combobox")]) {
          const touch = await control.evaluate(el => {
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return { tag: el.tagName, width: r.width, height: r.height, center: el.contains(hit), hit: hit?.tagName };
          });
          const info = `${width}x${height} scroll=${fraction} ${JSON.stringify(touch)}`;
          expect(touch.width, info).toBeGreaterThanOrEqual(44);
          expect(touch.height, info).toBeGreaterThanOrEqual(44);
          expect(touch.center, info).toBe(true);
        }
      }
    }
    const box = (await review.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(bar.getByRole("status")).toContainText(language === "ko" ? "초안 작성 중" : "Drafting");
    await expect(review).toHaveCount(0);
    await stop.press("Enter");
    await expect(page.locator("#automation-title")).toBeFocused();
    await expect(bar.getByRole("status")).toContainText("first");
    await expect(search).toHaveValue("first");
    expect(await calls.jsonValue()).toEqual([
      { rule_id: "second", action: "pause_for_review", expected_rule_revision: "second-rev" },
      { rule_id: "second", action: "pause" },
    ]);
  });
}
