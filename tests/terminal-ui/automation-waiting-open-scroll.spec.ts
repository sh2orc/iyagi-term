import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 확인을 기다리게 된 규칙 카드는 저절로 펼쳐진다. 그 카드가 보이는 영역보다 위에 있으면 늘어난 만큼 아래가 모두 밀린다.
// Chromium과 Playwright의 WebKit은 스크롤 앵커링으로 스스로 맞추지만, 앱이 쓰는 macOS의 WKWebView(26.6)는
// overflow-anchor를 지원하지 않는다 — 앵커링을 끈 조건이 앱의 엔진이고, 켠 조건에서는 두 번 옮기지 않는지를 본다.
const LAYOUTS = [["넓은 창", 1200, 520], ["한 열", 390, 700]] as const;
const COUNT = 12;
const TOP = 4;

type View = { scrollTop: number; tops: number[]; heights: number[] };

/** 규칙 `waiting`번째들이 입력 권한을 잃어 멈춘 상태로 바뀐다(데몬의 알림 — 목록 재조회도 같은 상태를 돌려준다). */
const publish = (page: Page, waiting: number[]) => page.evaluate(async ({ waiting, count }) => {
  const store = "/src/store/workbenchStore.ts";
  const panes = (await import(store)).useWorkbenchStore.getState().panes as Record<string, { sessionId: string }>;
  const session_id = Object.values(panes)[0].sessionId;
  const rules = Array.from({ length: count }, (_, i) => ({
    rule_id: `r-${i}`, status: "active", ended_reason: null, created_at_ms: count - i, updated_at_ms: 1,
    rule_revision: "rev1", execution_revision: "1",
    spec: { name: `rule ${i}`, target: { kind: "sessions", session_ids: [session_id] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      writer: { goal: "로그인 폼이 동작한다" } },
    targets: [{ session_id, fires: 0, ...(waiting.includes(i) ? { phase: "paused", reason_code: "ai-owner-changed" } : { phase: "watching" }) }],
  }));
  Object.assign(window.__mockDaemon!.client, { automationList: async () => structuredClone({ rules, history: [] }) });
  const automation = "/src/features/automation/automationStore.ts";
  const { useAutomationStore } = await import(automation);
  if (useAutomationStore.getState().loaded) useAutomationStore.setState({ rules: structuredClone(rules) });
}, { waiting, count: COUNT });

/** 스크롤하는 요소 — 넓은 창은 목록 기둥, 한 열로 쌓이면 바깥 본문이다. 카드의 위치는 그 위 끝에서 잰다. */
const measure = (page: Page, alignTo?: number) => page.evaluate(({ count, alignTo }) => {
  const column = document.querySelector<HTMLElement>(".automation-side")!;
  const view = getComputedStyle(column).overflowY === "visible" ? document.querySelector<HTMLElement>(".automation-body")! : column;
  const frame = view.getBoundingClientRect().top;
  const cards = Array.from({ length: count }, (_, i) => document.getElementById(`automation-rule-r-${i}`)!.getBoundingClientRect());
  if (alignTo !== undefined) view.scrollTop += cards[alignTo].top - frame;
  return { scrollTop: view.scrollTop, tops: cards.map(card => card.top - frame), heights: cards.map(card => card.height) };
}, { count: COUNT, alignTo }) as Promise<View>;

for (const anchoring of [false, true]) {
  for (const [layout, width, height] of LAYOUTS) {
    test(`위에서 저절로 펼쳐지는 카드가 보고 있던 규칙을 밀지 않는다 (${layout}, 스크롤 앵커링 ${anchoring ? "있음" : "없음"})`, async ({ page }) => {
      await prepare(page);
      await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
      if (!anchoring) await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
      await publish(page, []);
      await page.locator(".automation-button").click();
      await page.setViewportSize({ width, height });
      const toggle = (index: number) => page.locator(`#automation-rule-r-${index} .automation-rule-toggle`);
      await expect(page.locator(".automation-rule")).toHaveCount(COUNT);
      await expect(toggle(0)).toHaveAttribute("aria-expanded", "false");

      // 다섯 번째 규칙을 맨 위에 둔다 — 첫 규칙은 보이는 영역보다 위에 있다.
      await measure(page, TOP);
      const before = await measure(page);
      expect(Math.abs(before.tops[TOP])).toBeLessThan(1);
      expect(before.tops[0] + before.heights[0]).toBeLessThan(0);

      await publish(page, [0]);
      await expect(toggle(0)).toHaveAttribute("aria-expanded", "true");
      const above = await measure(page);
      const grown = above.heights[0] - before.heights[0];
      expect(grown).toBeGreaterThan(60);
      // 보고 있던 규칙은 모두 제자리고, 스크롤은 카드가 늘어난 만큼만 옮겨졌다(두 번 옮기지 않는다).
      for (let i = 1; i < COUNT; i += 1) expect(Math.abs(above.tops[i] - before.tops[i]), `규칙 ${i}`).toBeLessThan(1.5);
      expect(Math.abs(above.scrollTop - before.scrollTop - grown)).toBeLessThan(1.5);

      // 보이는 카드는 그 자리에서 펼쳐진다 — 위쪽은 그대로, 스크롤도 그대로, 아래만 늘어난 만큼 내려간다.
      await publish(page, [0, TOP + 1]);
      await expect(toggle(TOP + 1)).toHaveAttribute("aria-expanded", "true");
      const inside = await measure(page);
      const opened = inside.heights[TOP + 1] - above.heights[TOP + 1];
      expect(opened).toBeGreaterThan(60);
      expect(Math.abs(inside.scrollTop - above.scrollTop)).toBeLessThan(1.5);
      for (let i = 1; i <= TOP + 1; i += 1) expect(Math.abs(inside.tops[i] - above.tops[i]), `규칙 ${i}`).toBeLessThan(1.5);
      expect(Math.abs(inside.tops[TOP + 2] - above.tops[TOP + 2] - opened)).toBeLessThan(1.5);

      // 사람이 위의 카드를 접은 뒤 같은 상태가 다시 와도 다시 펼치거나 스크롤을 옮기지 않는다.
      await toggle(0).evaluate((button: HTMLElement) => button.click());
      await expect(toggle(0)).toHaveAttribute("aria-expanded", "false");
      const folded = await measure(page);
      await publish(page, [0, TOP + 1]);
      await publish(page, [0, TOP + 1]);
      await expect(toggle(0)).toHaveAttribute("aria-expanded", "false");
      const repeated = await measure(page);
      expect(Math.abs(repeated.scrollTop - folded.scrollTop)).toBeLessThan(1.5);
      for (let i = 1; i < COUNT; i += 1) expect(Math.abs(repeated.tops[i] - folded.tops[i]), `규칙 ${i}`).toBeLessThan(1.5);
    });
  }
}
