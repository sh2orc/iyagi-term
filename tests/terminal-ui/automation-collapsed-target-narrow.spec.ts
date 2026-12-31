import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

const LONG = "payment-service-redesign · migrate the ledger tables";
const SIZES = [[320, 568], [360, 640], [390, 844], [844, 390]] as const;

const clipped = (locator: Locator) => locator.evaluate((el) => el.scrollWidth > el.clientWidth);

// 접힌 대상 줄은 터미널 이름과 상태를 한 줄에 둔다. 둘을 길이에 비례해 함께 줄이면 좁은 화면에서 짧은 쪽까지
// 잘렸다 — 이름 "docs"는 "d…"로, 긴 이름 옆의 "감시 중"은 "감…"로 보였다. 줄이는 것은 긴 쪽뿐이다.
for (const touch of [false, true]) {
  test.describe(touch ? "터치 화면" : "마우스 창", () => {
    test.use(touch ? { isMobile: true, hasTouch: true } : {});

    test("접힌 대상 줄은 좁은 화면에서도 짧은 이름과 짧은 상태를 자르지 않는다", async ({ page }) => {
      await page.setViewportSize({ width: 844, height: 390 });
      await prepare(page);
      await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
      const sessionId = await page.evaluate(async () => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        const spec = {
          target: { kind: "all" as const }, agents: null, trigger: { kind: "idle" as const, quiet_ms: 300_000 },
          text: "echo ready", protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
        };
        const watching = await client.automationCreate({ spec: { ...spec, name: "감시 규칙" } });
        const paused = await client.automationCreate({ spec: { ...spec, name: "멈춘 규칙" } });
        paused.status = "paused";
        paused.targets[0].phase = "paused";
        client.seedAutomationRules([watching, paused]);
        return watching.targets[0].session_id;
      });
      const title = (text: string) => page.evaluate(([id, text]) => {
        const bytes = new TextEncoder().encode(String.fromCharCode(27) + "]0;" + text + String.fromCharCode(7));
        (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(id, bytes);
      }, [sessionId, text]);
      await page.locator(".automation-button").click();
      const row = (rule: string) => page.locator(".automation-rule").filter({ hasText: rule }).locator(".automation-target");
      for (const rule of ["감시 규칙", "멈춘 규칙"]) {
        const toggle = page.locator(".automation-rule").filter({ hasText: rule }).locator(".automation-rule-toggle");
        if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
        await expect(row(rule)).toHaveClass(/\bcollapsed\b/);
      }
      const watching = { name: row("감시 규칙").locator(".automation-target-name"), phase: row("감시 규칙").locator(".automation-phase") };
      const paused = { name: row("멈춘 규칙").locator(".automation-target-name"), phase: row("멈춘 규칙").locator(".automation-phase") };

      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        const tight = width < 600; // 가로 화면에서는 둘 다 들어간다.

        // 긴 이름 옆의 짧은 상태.
        await title(LONG);
        await expect(watching.name).toHaveText(LONG);
        await expect(watching.phase).toHaveText("감시 중");
        expect(await clipped(watching.phase), `${width}px · 감시 중`).toBe(false);
        expect(await clipped(watching.name), `${width}px · 긴 이름`).toBe(tight);

        // 긴 상태 문장 옆의 짧은 이름.
        await title("docs");
        await expect(paused.name).toHaveText("docs");
        expect(await clipped(paused.name), `${width}px · docs`).toBe(false);
        expect(await clipped(paused.phase), `${width}px · 멈춤 문장`).toBe(tight);

        // 펼치기 단추와 횟수는 그대로 한 줄에 남는다.
        for (const rule of ["감시 규칙", "멈춘 규칙"]) {
          const tops = await row(rule).locator(":scope > *:visible").evaluateAll((items) =>
            items.map((item) => Math.round(item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2)));
          expect(Math.max(...tops) - Math.min(...tops), `${width}px · ${rule} 한 줄`).toBeLessThanOrEqual(2);
        }
      }
    });
  });
}
