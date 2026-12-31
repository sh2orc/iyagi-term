import { expect, test, type Locator } from "@playwright/test";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

const SIZES = [[320, 568], [360, 640], [390, 844], [844, 390]] as const;
const TEXT = {
  ko: { apply: /^다시 작성해 적용/, cancel: /^적용 취소/, cancelled: "적용 취소됨" },
  en: { apply: /^Rewrite and apply/, cancel: /^Cancel application/, cancelled: "Application cancelled" },
} as const;

const clipped = (locator: Locator) => locator.evaluate((el) => el.scrollWidth > el.clientWidth);
const hit = (locator: Locator) => locator.evaluate((el) => {
  const box = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
});

// 저장 뒤 다시 작성 검토(최신 저장 목표 검토)의 두 단추는 터치 화면에서도 26px였다 — 같은 카드의 다른 단추는 44px다.
for (const touch of [true, false]) {
  test.describe(touch ? "터치 화면" : "마우스 창", () => {
    test.use(touch ? { isMobile: true, hasTouch: true } : {});

    for (const language of ["ko", "en"] as const) {
      test(`재작성 검토의 적용·취소 단추는 좁은 화면에서 ${touch ? "44px 터치 영역을 갖고" : "작은 크기 그대로"} 눌린다 (${language})`, async ({ page }) => {
        await page.setViewportSize({ width: 844, height: 390 });
        await prepare(page);
        await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
        const calls = await page.evaluateHandle(async language => {
          const i18n = "/src/i18n/index.ts";
          (await import(i18n)).useI18nStore.setState({ language });
          const store = "/src/store/workbenchStore.ts";
          const panes = (await import(store)).useWorkbenchStore.getState().panes as Record<string, { sessionId: string }>;
          const session_id = Object.values(panes)[0].sessionId;
          // AI 작성 중 저장되어 검토를 기다리는 보호 규칙 둘 — 하나는 적용을, 하나는 취소를 누른다.
          const rules = ["apply-rule", "cancel-rule"].map((name, index) => ({
            rule_id: name, status: "active", ended_reason: null, created_at_ms: index, updated_at_ms: index, rule_revision: "rev1",
            spec: { name, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
              text: "", writer: { goal: "로그인 폼이 동작한다" }, protected: true, submit: true, pause_on_user_input: true },
            targets: [{ session_id, fires: 0, phase: "paused", reason_code: "edit-review" as string | null }],
          }));
          const calls: unknown[] = [];
          Object.assign(window.__mockDaemon!.client, {
            automationList: async () => structuredClone({ rules, history: [] }),
            automationUpdate: async (params: { rule_id: string; action: string; session_id?: string; expected_rule_revision?: string }) => {
              const { rule_id, action, session_id, expected_rule_revision } = params;
              calls.push({ rule_id, action, session_id, expected_rule_revision });
              const rule = rules.find(item => item.rule_id === rule_id)!;
              // 데몬처럼: 다시 작성은 대상을 다시 지켜보게 하고, 취소는 멈춘 채 사유만 바꾼다.
              if (action === "recompose_edited") Object.assign(rule.targets[0], { phase: "watching", reason_code: null });
              if (action === "cancel_edited") rule.targets[0].reason_code = "edit-cancelled";
              return structuredClone(rule);
            },
          });
          return { calls, session_id };
        }, language);
        const { session_id } = await calls.jsonValue();
        await page.locator(".automation-button").click();
        const text = TEXT[language];
        const cards = ["apply-rule", "cancel-rule"].map(name => page.locator(".automation-rule").filter({ hasText: name }));
        for (const card of cards) {
          await expandRuleCard(card);
          const details = card.locator(".automation-safety-summary > details");
          await expect(details).toHaveCount(1);
          await details.locator("summary").click();
          await expect(details).toHaveAttribute("open", "");
        }

        for (const [width, height] of SIZES) {
          await page.setViewportSize({ width, height });
          for (const card of cards) {
            const block = card.locator(".automation-safety-summary", { has: page.locator("details") });
            const apply = card.getByRole("button", { name: text.apply });
            const cancel = card.getByRole("button", { name: text.cancel });
            const edge = (await card.boundingBox())!;
            for (const button of [apply, cancel]) {
              await button.scrollIntoViewIfNeeded();
              const box = (await button.boundingBox())!;
              if (touch) {
                expect(box.height, `${width}px 높이`).toBeGreaterThanOrEqual(44);
                expect(box.width, `${width}px 너비`).toBeGreaterThanOrEqual(44);
                await button.tap({ trial: true });
              } else {
                // 마우스 창에서는 카드의 다른 단추보다 커지지 않는다.
                expect(box.height, `${width}px 높이`).toBeLessThan(44);
              }
              expect(box.x, `${width}px 왼쪽`).toBeGreaterThanOrEqual(edge.x);
              expect(box.x + box.width, `${width}px 오른쪽`).toBeLessThanOrEqual(edge.x + edge.width);
              expect(await clipped(button), `${width}px 글자 잘림`).toBe(false);
              expect(await hit(button), `${width}px 가림`).toBe(true);
            }
            // 두 단추는 겹치지 않고 위아래로 놓인다 — 스크롤이 바뀌기 전에 함께 잰다.
            const [first, second] = await block.locator("button").evaluateAll((buttons) =>
              buttons.map((button) => ({ top: button.getBoundingClientRect().top, bottom: button.getBoundingClientRect().bottom })));
            expect(second.top, `${width}px 겹침`).toBeGreaterThanOrEqual(first.bottom);
            expect(await clipped(block), `${width}px 블록 가로 넘침`).toBe(false);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
              `${width}px 화면 가로 넘침`).toBe(true);
          }
        }

        // 가장 좁은 화면에서 실제로 누른다 — 각 단추는 그 규칙·그 터미널·검토한 버전으로만 요청한다.
        await page.setViewportSize({ width: 320, height: 568 });
        const press = (button: Locator) => touch ? button.tap() : button.click();
        await press(cards[0].getByRole("button", { name: text.apply }));
        await expect(cards[0].locator(".automation-safety-summary > details")).toHaveCount(0);
        await press(cards[1].getByRole("button", { name: text.cancel }));
        await expect(cards[1].locator(".automation-safety-summary > details")).toHaveCount(0);
        await expandRuleCard(cards[1]);
        await expect(cards[1]).toContainText(text.cancelled);
        expect((await calls.jsonValue()).calls).toEqual([
          { rule_id: "apply-rule", action: "recompose_edited", session_id, expected_rule_revision: "rev1" },
          { rule_id: "cancel-rule", action: "cancel_edited", session_id, expected_rule_revision: "rev1" },
        ]);
      });
    }
  });
}
