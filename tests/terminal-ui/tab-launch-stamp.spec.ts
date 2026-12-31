import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import { stampFirstTab } from "./launchStamp";

/**
 * 탭의 "확인 중" 배지(TabLaunchStamp)가 좁은 폭에서도 상태를 보이는가 — 실제 엔진으로 잰다.
 *
 * 탭 배지는 90px에서 말줄임된다(workbench.css `.tab-badge`). 상태가 문구 끝에 있던 때("Claude Code 확인 중…")는
 * 긴 CLI 이름에서 상태가 말줄임 뒤로 사라져, 탭만 보고는 무슨 배지인지 알 수 없었다. 지금은 다른 탭 배지처럼
 * 상태가 앞이다("확인 중 · Claude Code") — 이름은 잘려도 상태는 남고, 전체 문구는 풍선말과 낭독에 남는다.
 */

/**
 * 상태 글자가 끝나는 폭과, 배지에서 글자가 보이는 폭. 말줄임된 글의 좌표는 엔진마다 달리 읽히므로(WebKit은 가려진
 * 글자도 보이는 영역 안으로 알린다) 한도만 푼 복제본에서 글자 폭을 재고, 실제 배지의 안쪽 폭과 견준다.
 */
function badgeLayout(page: Page, state: string) {
  return page.getByRole("tab").nth(0).locator(".tab-badge-checking").evaluate((badge, state) => {
    const text = badge.textContent ?? "";
    const at = text.indexOf(state);
    const clone = badge.cloneNode(true) as HTMLElement;
    Object.assign(clone.style, { position: "absolute", visibility: "hidden", maxWidth: "none", overflow: "visible" });
    badge.parentElement!.appendChild(clone);
    const range = document.createRange();
    const widthOf = (value: string) => {
      clone.textContent = value;
      range.selectNodeContents(clone);
      return range.getBoundingClientRect().width;
    };
    const full = widthOf(text);
    const throughState = widthOf(text.slice(0, Math.max(at, 0) + state.length));
    const ellipsis = widthOf("\u2026");
    clone.remove();
    const box = badge.getBoundingClientRect();
    const style = getComputedStyle(badge);
    const inner = box.width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) -
      parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const cut = full > inner + 0.5;
    const tab = badge.closest('[role="tab"]')!.getBoundingClientRect();
    return {
      text, at, cut, width: box.width, full, throughState,
      // 잘린 배지의 끝은 말줄임표가 차지한다.
      shown: inner - (cut ? ellipsis : 0),
      insideTab: box.left >= tab.left && box.right <= tab.right,
      title: badge.getAttribute("title") ?? "",
    };
  }, state);
}

for (const [language, state] of [["ko", "확인 중"], ["en", "Checking"]] as const) {
  test(`좁은 창에서도 탭의 확인 중 배지는 상태 글자를 보인다(${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(`import("/src/i18n/index.ts").then((i18n) => i18n.useI18nStore.setState({ language: ${JSON.stringify(language)} }))`);
    await page.getByTestId("new-tab-button").click();
    const tabs = page.getByRole("tab");
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    const badge = tabs.nth(0).locator(".tab-badge-checking");

    // 표시 이름이 긴 CLI부터 짧은 CLI까지, 넓은 창과 탭 막대가 있는 가장 좁은 창에서(600px 이하는 모바일 화면이다).
    for (const [agent, name] of [["claude", "Claude Code"], ["mcode", "MiniMax Code"], ["codex", "Codex"]] as const) {
      for (const width of [1280, 601]) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => stampFirstTab(page, agent)).toBe(true);
        await expect(badge).toContainText(name);
        await badge.scrollIntoViewIfNeeded();
        const layout = await badgeLayout(page, state);
        const where = `${name} @ ${width}px: ${JSON.stringify(layout)}`;
        expect(layout.at, where).toBeGreaterThanOrEqual(0);
        // 배지는 탭 안에 있고 90px 한도를 넘지 않는다.
        expect(layout.insideTab, where).toBe(true);
        expect(layout.width, where).toBeLessThanOrEqual(90.5);
        // 상태 글자는 말줄임에 가려지지 않는다.
        expect(layout.throughState, where).toBeLessThanOrEqual(layout.shown + 0.5);
        // 잘린 이름은 풍선말로 끝까지 읽는다.
        expect(layout.title, where).toContain(name);
      }
    }
  });
}
