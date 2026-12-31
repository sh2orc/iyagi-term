import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 터미널에서 자동 입력 화면을 열면 그 터미널을 보는 규칙 카드를 한 번 찾아가 보인다. 규칙이 12개를 넘으면 목록이 화면 밖
// 카드를 떼었다가 스크롤해 돌아오면 다시 붙이는데, 그때마다 찾아가기가 다시 실행되어 위로 스크롤하던 화면이 그 카드로
// 끌려갔다(초점이 화면 제목에 있을 때 420~460px). 현재 규칙이 처음 붙는 카드들 밖에 있으면 들어올 때는 찾아가지 못하고,
// 스크롤하다 카드가 처음 붙는 순간에야 끌려갔다(700 → 1120). 앱의 WKWebView에는 스크롤 앵커링이 없어 두 조건을 모두 본다.
const COUNT = 30;
const CURRENT = 10;
/** 처음 붙는 카드 12개 밖의 규칙. */
const FAR = 20;
const STEP = 100;

type View = { scrollTop: number; room: number; height: number; rects: Record<string, [number, number]>; focus: string; current: string | null };

/** 규칙 30개 — `current`번째만 그 터미널에서 멈춰 있어 현재 규칙이 된다. `known`이면 앱이 이미 받아 둔 목록처럼 스토어에도 넣는다. */
const seed = (page: Page, current: number, known = false) => page.evaluate(async ({ count, current, known }) => {
  const store = "/src/store/workbenchStore.ts";
  const automation = "/src/features/automation/automationStore.ts";
  const panes = (await import(store)).useWorkbenchStore.getState().panes as Record<string, { sessionId: string }>;
  const session_id = Object.values(panes)[0].sessionId;
  const rules = Array.from({ length: count }, (_, i) => ({
    rule_id: `r-${i}`, status: "active", ended_reason: null, created_at_ms: count - i, updated_at_ms: 1,
    rule_revision: "rev1", execution_revision: "1",
    spec: { name: `rule ${i}`, target: { kind: "sessions", session_ids: [session_id] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      writer: { goal: "로그인 폼이 동작한다" } },
    // 사람이 볼 대상이 있는 규칙이 현재 규칙이 된다 — 직접 취소해 멈춰 둔 상태라 카드는 접힌 채다.
    targets: [{ session_id, fires: 0, ...(i === current ? { phase: "paused", reason_code: "ai-turn-cancelled" } : { phase: "watching" }) }],
  }));
  Object.assign(window.__mockDaemon!.client, { automationList: async () => structuredClone({ rules, history: [] }) });
  if (known) (await import(automation)).useAutomationStore.setState({ rules: structuredClone(rules) });
}, { count: COUNT, current, known });

/** 목록을 스크롤하는 요소 기준의 카드 위치(붙어 있는 카드만)와 초점. `delta`를 주면 먼저 그만큼 스크롤하고 다시 그려지길 기다린다. */
const view = (page: Page, delta = 0) => page.evaluate(async ({ count, delta }) => {
  const scroller = document.querySelector<HTMLElement>(".automation-side")!;
  if (delta) {
    scroller.scrollTop += delta;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80))));
  }
  const frame = scroller.getBoundingClientRect().top;
  const rects: Record<string, [number, number]> = {};
  for (let i = 0; i < count; i += 1) {
    const rect = document.getElementById(`automation-rule-r-${i}`)?.getBoundingClientRect();
    if (rect) rects[i] = [rect.top - frame, rect.bottom - frame];
  }
  return { scrollTop: scroller.scrollTop, room: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
    height: scroller.clientHeight, rects, focus: document.activeElement?.id ?? "",
    current: document.querySelector('.automation-rule[aria-current="true"]')?.id ?? null };
}, { count: COUNT, delta }) as Promise<View>;

/** 끝에 닿을 때까지 `delta`씩 스크롤한다 — 지나는 카드의 높이가 모두 측정된다(측정 전 어림 56px, 실제 54px). */
const walk = async (page: Page, delta: number) => {
  for (let last = NaN, now = (await view(page)).scrollTop, turn = 0; now !== last && turn < 40; turn += 1) {
    last = now;
    now = (await view(page, delta)).scrollTop;
  }
};

/** `delta`씩 끝 가까이까지 걸으며 매 걸음에 스크롤과 보이던 카드가 딱 그만큼만 움직였는지 본다. 걸음마다의 화면을 돌려준다. */
const steps = async (page: Page, delta: number) => {
  const views = [await view(page)];
  const size = Math.abs(delta);
  for (let step = 1; ; step += 1) {
    const before = views[views.length - 1];
    // 아래 끝은 아직 측정되지 않은 카드만큼 줄어들 수 있어 한 걸음 남기고 멈춘다.
    if (delta < 0 ? before.scrollTop < size : before.room < 2 * size) return views;
    const after = await view(page, delta);
    expect(Math.abs(after.scrollTop - before.scrollTop - delta), `${step}번째 걸음의 스크롤`).toBeLessThan(1.5);
    for (const [rule, [top, bottom]] of Object.entries(before.rects)) {
      if (bottom <= 0 || top >= before.height || !(rule in after.rects)) continue;
      expect(Math.abs(after.rects[rule][0] - top + delta), `${step}번째 걸음의 규칙 ${rule}`).toBeLessThan(1.5);
    }
    views.push(after);
  }
};

const open = async (page: Page, anchoring: boolean, current: number, known = false) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  if (!anchoring) await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
  await seed(page, current, known);
  await page.setViewportSize({ width: 1200, height: 520 });
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-rule").first()).toBeVisible();
};

/** 그 규칙의 카드가 붙은 걸음이 있고, 붙어 있는 동안 현재 규칙으로 표시됐는지 본다. */
const expectMountedAsCurrent = (views: View[], rule: number) => {
  const mounted = views.filter(item => String(rule) in item.rects);
  expect(mounted.length).toBeGreaterThan(0);
  for (const item of mounted) expect(item.current).toBe(`automation-rule-r-${rule}`);
  expect(views[views.length - 1].focus).toBe("automation-title");
};

for (const anchoring of [false, true]) {
  const mode = `(스크롤 앵커링 ${anchoring ? "있음" : "없음"})`;

  test(`긴 목록을 위로 스크롤할 때 현재 터미널의 규칙 카드가 다시 붙어도 화면이 끌려가지 않는다 ${mode}`, async ({ page }) => {
    await open(page, anchoring, CURRENT);
    const current = page.locator(`#automation-rule-r-${CURRENT}`);
    await expect(current).toHaveAttribute("aria-current", "true");

    // 화면을 열 때는 접힌 곳 아래에 있던 현재 규칙을 찾아가 보인다 — 초점은 화면 제목에 있다.
    await expect.poll(async () => {
      const { scrollTop, height, rects } = await view(page);
      return scrollTop > 0 && rects[CURRENT][0] >= -1 && rects[CURRENT][1] <= height + 1;
    }).toBe(true);
    expect((await view(page)).focus).toBe("automation-title");

    // 맨 아래까지 내려가면 현재 규칙의 카드는 목록에서 떼어진다.
    await walk(page, 2 * STEP);
    await expect(current).toHaveCount(0);

    // 100px씩 올라온다 — 카드가 다시 붙는 걸음을 지나서도 매번 딱 그만큼만 움직여야 한다.
    expectMountedAsCurrent(await steps(page, -STEP), CURRENT);
  });

  test(`현재 규칙이 처음 붙는 카드들 밖에 있어도 화면을 열 때 찾아가고, 그 뒤에는 목록을 붙잡지 않는다 ${mode}`, async ({ page }) => {
    await open(page, anchoring, FAR, true);

    // 화면을 열면 보이는 곳 한참 아래에 있어 붙지도 않았던 현재 규칙이 보인다 — 초점은 화면 제목에 있다.
    await expect.poll(async () => {
      const { height, rects } = await view(page);
      return FAR in rects && rects[FAR][0] >= -1 && rects[FAR][1] <= height + 1;
    }).toBe(true);
    const entry = await view(page);
    expect(entry.current).toBe(`automation-rule-r-${FAR}`);
    expect(entry.focus).toBe("automation-title");

    // 들어올 때 한 번뿐이다 — 맨 위로 올라가면 카드는 떼어지고 화면은 맨 위에 머문다.
    await walk(page, -2 * STEP);
    await expect(page.locator(`#automation-rule-r-${FAR}`)).toHaveCount(0);
    expect((await view(page)).scrollTop).toBe(0);

    // 다시 내려가 카드가 붙어도 매 걸음은 딱 그만큼이다(지나온 카드의 높이는 위에서 모두 측정됐다).
    await walk(page, 2 * STEP);
    await walk(page, -2 * STEP);
    expectMountedAsCurrent(await steps(page, STEP), FAR);
  });

  test(`들어온 뒤에 현재 규칙이 된 카드가 스크롤 중에 처음 붙어도 화면이 끌려가지 않는다 ${mode}`, async ({ page }) => {
    await open(page, anchoring, 2, true);
    await expect(page.locator("#automation-rule-r-2")).toHaveAttribute("aria-current", "true");

    // 모든 카드의 높이가 측정되게 끝까지 내려갔다가 맨 위로 돌아온다 — 아래쪽 카드는 다시 떼어진다.
    await walk(page, 2 * STEP);
    await walk(page, -2 * STEP);
    const far = page.locator(`#automation-rule-r-${FAR}`);
    await expect(far).toHaveCount(0);

    // 보이지 않는 규칙이 그 터미널에서 멈춘다 — 이제 그 규칙이 현재 규칙이지만 화면은 그대로다.
    await seed(page, FAR, true);
    await expect(page.locator("#automation-rule-r-2")).not.toHaveAttribute("aria-current", "true");
    await expect(far).toHaveCount(0);
    expect((await view(page)).scrollTop).toBe(0);

    expectMountedAsCurrent(await steps(page, STEP), FAR);
  });

  test(`목록이 화면을 연 직후에 도착해도 처음 붙는 카드들 밖의 현재 규칙을 찾아간다 ${mode}`, async ({ page }) => {
    // 화면이 열릴 때 스토어에는 이 규칙들이 없고, 화면의 첫 조회로 목록이 온다.
    await open(page, anchoring, FAR);
    await expect.poll(async () => {
      const { height, rects } = await view(page);
      return FAR in rects && rects[FAR][0] >= -1 && rects[FAR][1] <= height + 1;
    }).toBe(true);
    const entry = await view(page);
    expect(entry.current).toBe(`automation-rule-r-${FAR}`);
    expect(entry.focus).toBe("automation-title");
  });
}
