import { expect, test, type Page } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

// macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 tabindex 없는 단추·체크 상자·링크를 지나치고
// Option+Tab만 거기에 멈춘다. 미션 화면은 Workbench가 MissionPagePlainTab으로 그려 tabindex="0"을 적는다
// (src/app/plainTabStops.ts). 그래서 plain Tab과 Option+Tab이 같은 곳에 같은 순서로 멈춰야 한다.

const SKIPPED_BY_WEBKIT = "button, input:is([type=checkbox], [type=radio], [type=submit], [type=button], [type=reset]), a[href]";

/** 미션 화면 본문에서 시작해 초점이 화면 밖으로 나갈 때까지 누른다. 같은 요소를 다시 만나면(갇힘) 멈춘다. */
async function walk(page: Page, key: string): Promise<{ stops: string[]; left: string | null }> {
  await page.getByTestId("mission-page").focus();
  const stops: string[] = [];
  for (let press = 0; press < 200; press++) {
    await page.keyboard.press(key);
    const stop = await page.evaluate(() => {
      const active = document.activeElement;
      const inside = !!active?.closest("[data-testid=mission-page]");
      // 두 번의 이동에서 같은 요소는 같은 번호를 받는다.
      const store = window as unknown as { __tabIds?: WeakMap<Element, number>; __tabCount?: number };
      const ids = store.__tabIds ??= new WeakMap();
      if (active && !ids.has(active)) ids.set(active, store.__tabCount = (store.__tabCount ?? 0) + 1);
      const label = active?.getAttribute("data-testid") ?? active?.getAttribute("aria-label") ?? active?.textContent?.trim().slice(0, 24) ?? "";
      return { inside, id: `${active?.tagName.toLowerCase()}#${active ? ids.get(active) : 0} ${label}` };
    });
    if (!stop.inside) return { stops, left: stop.id };
    if (stops.includes(stop.id)) return { stops: [...stops, `REPEAT ${stop.id}`], left: null };
    stops.push(stop.id);
  }
  return { stops, left: null };
}

test("미션 화면: plain Tab이 Option+Tab과 같은 곳에 멈추고 끝에서 화면 밖으로 나간다", async ({ page, browserName }) => {
  await prepare(page);
  await seedAndOpen(page, { title: "탭 이동 확인", agents: 2 });
  const missionPage = page.getByTestId("mission-page");

  // 실제 Workbench 경로가 래퍼를 거친다 — 배치에 끼지 않는 상자 바로 안에 화면이 있고, 단추마다 tabindex가 적혔다.
  expect(await missionPage.evaluate(node => (node.parentElement as HTMLElement | null)?.style.display)).toBe("contents");
  const unmarked = await missionPage.evaluate((node, selector) => [...node.querySelectorAll(selector)]
    .filter(control => !control.hasAttribute("tabindex"))
    .map(control => control.getAttribute("data-testid") ?? control.textContent?.trim()), SKIPPED_BY_WEBKIT);
  expect(unmarked).toEqual([]);

  const plain = await walk(page, "Tab");
  // Option+Tab은 WebKit이 모든 컨트롤에 멈추는 기준이다. Chromium의 Tab은 원래 그렇다.
  const full = await walk(page, browserName === "webkit" ? "Alt+Tab" : "Tab");
  const buttons = plain.stops.filter(stop => stop.startsWith("button#"));
  expect(buttons.length, plain.stops.join("\n")).toBeGreaterThan(3);
  expect(plain.stops).toEqual(full.stops);
  expect(plain.left, plain.stops.join("\n")).not.toBeNull();
});
