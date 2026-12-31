import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import { stampFirstTab } from "./launchStamp";

/**
 * "확인 중"(데몬이 실행 명령만 보고 한 임시 식별)이 화면 낭독기에 닿는가 — 접근성 이름·설명·역할을 엔진에서 읽는다.
 *
 * 탭은 이름에, 창 머리글은 알림 영역(status)에 싣는다. 터미널 관제 카드는 초점을 받는 것이 이동 단추뿐인데 단추
 * 이름은 "AI CLI 미감지"라고만 해서, 카드를 초점으로 오가면 화면의 "확인 중"이 들리지 않았다 — 지금은 단추의 설명이
 * 상태 뒤에 함께 읽는다.
 *
 * 창 머리글의 알림 영역은 글보다 먼저 있어야 한다. 낭독기는 이미 접근성 트리에 있는 알림 영역의 변화를 읽는다 —
 * 글과 함께 새로 생긴 영역은 읽히지 않을 수 있다. 실제 낭독은 여기서 들을 수 없으므로 그 조건을 엔진에서 확인한다.
 * "확인 중"도, 확인된 뒤의 AI 배지도 같은 영역에 들어온다. 그 AI가 끝난 것도 같은 영역이 알린다 — 영역에서 글이 지워지는
 * 것은 낭독되지 않으므로, 배지만 내리면 끝난 줄 알 수 없다.
 */

/**
 * 지금 드러나 있는 창의 알림 영역들을 기억해 두고(숨긴 것은 역할로 찾히지 않는다), 나중에 어떤 글을 싣는 영역이 그때부터
 * 있던 것인지 답하는 함수를 돌려준다. Chromium은 엔진의 접근성 트리로도 확인한다 — 빈 영역이 트리에서 빠지면 미리 둔
 * 의미가 없다. 눈에 보이지 않게 실은 글(`shown: false`)도 접근성 트리에는 드러나 있어야 한다.
 */
async function rememberRegions(page: Page, pane: Locator, browserName: string): Promise<(text: string, shown?: boolean) => Promise<boolean>> {
  await pane.getByRole("status").evaluateAll((regions) => { (window as { __statusBefore?: Set<Element> }).__statusBefore = new Set(regions); });
  const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
  const exposedBefore = new Set<number>();
  if (cdp) {
    await cdp.send("Accessibility.enable");
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    for (const node of nodes) if (!node.ignored && node.role?.value === "status" && node.backendDOMNodeId) exposedBefore.add(node.backendDOMNodeId);
  }
  return async (text, shown = true) => {
    const carrier = pane.getByRole("status").filter({ hasText: text });
    await expect(carrier).toHaveCount(1);
    if (shown) await expect(carrier).toBeVisible();
    expect(await carrier.ariaSnapshot()).toContain(text);
    if (cdp) {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: `[...document.querySelectorAll('.pane-header [role="status"]')].find((region) => region.textContent.includes(${JSON.stringify(text)}))`,
      });
      const { node } = await cdp.send("DOM.describeNode", { objectId: result.objectId! });
      expect(exposedBefore.has(node.backendNodeId), `Chromium 접근성 트리에 미리 있던 영역: ${text}`).toBe(true);
    }
    return carrier.evaluate((region) => (window as { __statusBefore?: Set<Element> }).__statusBefore!.has(region));
  };
}

test("터미널 관제의 이동 단추는 확인 중을 설명으로 읽고, 확인되면 이름이 그 CLI로 바뀐다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByRole("button", { name: "터미널 관제", exact: true }).click();
  const card = page.locator(".terminal-overview").getByRole("article");
  const button = card.getByRole("button");
  const chip = card.locator(".terminal-overview-checking");
  await expect(button).toHaveAccessibleDescription("실행 중");

  await expect.poll(() => stampFirstTab(page, "codex")).toBe(true);
  await expect(chip).toHaveText("Codex 확인 중…");
  // 확인 전: 이름은 AI 터미널로 부르지 않고, 설명이 상태 뒤에 "확인 중"을 읽는다.
  await expect(button).toHaveAccessibleName(/ · AI CLI 미감지 · /);
  await expect(button).toHaveAccessibleDescription("실행 중 Codex 확인 중…");

  await expect.poll(() => stampFirstTab(page, "codex", true)).toBe(true);
  await expect(chip).toHaveCount(0);
  await expect(button).toHaveAccessibleName(/ · Codex · /);
  await expect(button).toHaveAccessibleDescription("실행 중");
});

test("탭은 이름에, 창 머리글은 알림 영역에 확인 중을 싣는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => stampFirstTab(page, "codex")).toBe(true);
  // 보고 있지 않은 탭: 탭 이름이 상태를 싣는다.
  await expect(tabs.nth(0)).toHaveAccessibleName(/확인 중 · Codex$/);

  // 보고 있는 탭: 탭 이름에는 싣지 않고, 창 머리글의 알림 영역이 읽는다.
  await tabs.nth(0).click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(tabs.nth(0)).not.toHaveAccessibleName(/확인 중/);
  const pane = page.getByRole("region", { name: /^터미널 창 / });
  await expect(pane.getByRole("status").filter({ hasText: "Codex 확인 중…" })).toBeVisible();

  // 확인되면 "확인 중"은 내려가고 AI 배지가 같은 알림 영역 역할로 선다.
  await expect.poll(() => stampFirstTab(page, "codex", true)).toBe(true);
  await expect(pane.getByRole("status").filter({ hasText: "확인 중" })).toHaveCount(0);
  await expect(pane.locator('.pane-agent-badge[role="status"]')).toContainText("Codex");
});

test("창 머리글의 알림 영역은 확인 중보다 먼저 있고, 그 안의 글만 채워지고 바뀐다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const pane = page.getByRole("region", { name: /^터미널 창 / });
  const carriedByEarlierRegion = await rememberRegions(page, pane, browserName);

  await expect.poll(() => stampFirstTab(page, "codex")).toBe(true);
  expect(await carriedByEarlierRegion("Codex 확인 중…")).toBe(true);
  // 표시는 머리글의 다른 것들과 같은 간격으로 선다.
  expect(await pane.locator(".pane-launch-stamp").evaluate((chip) => {
    const header = chip.closest(".pane-header")!;
    const before = [...header.children].filter((child) => child.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING &&
      !child.contains(chip) && getComputedStyle(child).position === "static" && child.getBoundingClientRect().width > 0).pop()!;
    return chip.getBoundingClientRect().left - before.getBoundingClientRect().right - parseFloat(getComputedStyle(header).columnGap);
  })).toBeCloseTo(0, 1);
  // 다른 CLI로 바뀌면 같은 영역의 글이 바뀐다.
  await expect.poll(() => stampFirstTab(page, "claude")).toBe(true);
  expect(await carriedByEarlierRegion("Claude Code 확인 중…")).toBe(true);
  // 끝내 확인되지 않으면 글만 내려가고, 다시 뜨면 같은 영역이 또 읽는다.
  await expect.poll(() => stampFirstTab(page, null)).toBe(true);
  await expect(pane.getByRole("status").filter({ hasText: "확인 중" })).toHaveCount(0);
  // 빈 영역은 머리글에서 자리를 차지하지 않는다 — 감췄을 때와 다른 것들의 자리가 같다.
  expect(await pane.locator(".pane-launch-stamp-live").evaluate((region: HTMLElement) => {
    const others = [...region.parentElement!.children].filter((child) => child !== region);
    const places = () => others.map((child) => child.getBoundingClientRect().left).join();
    const shown = places();
    region.style.display = "none";
    const hidden = places();
    region.style.display = "";
    return region.textContent === "" && shown === hidden;
  })).toBe(true);
  await expect.poll(() => stampFirstTab(page, "codex")).toBe(true);
  expect(await carriedByEarlierRegion("Codex 확인 중…")).toBe(true);
});

for (const [how, checkingFirst] of [["바로 감지돼도", false], ["확인 중을 거쳐도", true]] as const) {
  test(`AI 배지는 ${how} 미리 있던 알림 영역에 들어온다`, async ({ page, browserName }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const pane = page.getByRole("region", { name: /^터미널 창 / });
    const carriedByEarlierRegion = await rememberRegions(page, pane, browserName);
    if (checkingFirst) {
      await expect.poll(() => stampFirstTab(page, "codex")).toBe(true);
      expect(await carriedByEarlierRegion("Codex 확인 중…")).toBe(true);
    }

    await expect.poll(() => stampFirstTab(page, "codex", true)).toBe(true);
    await expect(pane.locator(".pane-agent-badge")).toContainText("Codex");
    await expect(pane.getByRole("status").filter({ hasText: "확인 중" })).toHaveCount(0);
    expect(await carriedByEarlierRegion("Codex")).toBe(true);

    // AI가 끝나면 영역은 비운 채 남고, 다음 AI도 같은 영역이 읽는다.
    await expect.poll(() => stampFirstTab(page, null)).toBe(true);
    await expect(pane.locator(".pane-agent-badge")).toHaveCount(0);
    await expect.poll(() => stampFirstTab(page, "claude", true)).toBe(true);
    expect(await carriedByEarlierRegion("Claude Code")).toBe(true);
  });
}

test("AI가 끝나면 미리 있던 알림 영역이 그 사실을 싣고, 머리글 배치는 AI가 뜨기 전과 같다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const pane = page.getByRole("region", { name: /^터미널 창 / });
  // CPU·RAM 칸은 값에 따라 폭이 달라져 뺀다(오른쪽 끝 단추들의 자리는 그 뒤에서 확인된다).
  const layout = () => pane.locator(".pane-header").evaluate((header) => [...header.children].filter((child) => !child.matches(".pane-usage"))
    .map((child) => { const box = child.getBoundingClientRect(); return [child.className, box.left, box.top, box.width, box.height].join(" "); }).join("\n"));
  const before = await layout();
  const carriedByEarlierRegion = await rememberRegions(page, pane, browserName);
  await expect.poll(() => stampFirstTab(page, "codex", true)).toBe(true);
  await expect(pane.locator(".pane-agent-badge")).toContainText("Codex");
  expect(await layout()).not.toBe(before);

  // 그 CLI만 끝나고 터미널은 살아 있다: 배지가 내려간 자리에서 같은 영역이 끝났다고 알린다 — 화면에는 그리지 않는다.
  await expect.poll(() => stampFirstTab(page, null)).toBe(true);
  await expect(pane.locator(".pane-agent-badge")).toHaveCount(0);
  expect(await carriedByEarlierRegion("Codex 종료됨", false)).toBe(true);
  expect(await layout()).toBe(before);

  // 다음 표시가 오면 끝났다는 글은 물러난다.
  await expect.poll(() => stampFirstTab(page, "claude")).toBe(true);
  expect(await carriedByEarlierRegion("Claude Code 확인 중…")).toBe(true);
  await expect(pane.getByRole("status").filter({ hasText: "종료됨" })).toHaveCount(0);
  // 확인되지 못하고 내려가도 앞서 끝난 AI를 다시 알리지 않는다.
  await expect.poll(() => stampFirstTab(page, null)).toBe(true);
  await expect(pane.getByRole("status").filter({ hasText: "확인 중" })).toHaveCount(0);
  await expect(pane.getByRole("status").filter({ hasText: "종료됨" })).toHaveCount(0);
});
