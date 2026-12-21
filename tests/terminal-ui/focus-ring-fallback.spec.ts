import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

/**
 * 키보드 초점 링 바탕값(src/app/focusRing.css, index.html이 불러온다) — 화면이 따로 정한 초점 모양이 없는 단추·선택
 * 상자·Tab으로 가는 요소. WebKit(macOS 앱 엔진) 기본 링은 초점 전후 대비가 다크 2.6:1·라이트 2.1:1로 3:1에 못 미쳤고,
 * Chrome 기본 링은 강조색으로 채운 셸 선택 단추 위에서 묻혔다. 컨트롤 테두리 둘레 띠에서 3:1 이상 바뀐 넓이가 1px 한
 * 바퀴(2×(가로+세로)) 이상인지 본다. 탭 막대·상태 표시줄에 바로 놓인 단추는 바깥이 잘리므로 안쪽 링이다.
 */

type Rect = { x: number; y: number; width: number; height: number };

/**
 * 같은 영역(clip)의 두 화면(PNG)에서 컨트롤(box, clip 기준) 테두리 둘레 띠 — 안쪽 3px부터 clip 끝(바깥 8px)까지 — 의
 * 대비가 3:1 이상 바뀐 넓이(CSS px²). 더 안쪽(글자·실시간 수치)은 세지 않는다.
 */
function strongChangesOnEdge(page: Page, clip: Rect, box: Rect, before: Buffer, after: Buffer): Promise<number> {
  return page.evaluate(async ({ first, second, clipWidth, inner }) => {
    const pixels = async (base64: string) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d") as CanvasRenderingContext2D;
      context.drawImage(image, 0, 0);
      return { data: context.getImageData(0, 0, image.width, image.height).data, width: image.width };
    };
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (data: Uint8ClampedArray, i: number) =>
      0.2126 * channel(data[i]) + 0.7152 * channel(data[i + 1]) + 0.0722 * channel(data[i + 2]);
    const [{ data: x, width }, { data: y }] = [await pixels(first), await pixels(second)];
    const scale = width / clipWidth;
    let count = 0;
    for (let i = 0; i < x.length; i += 4) {
      const [px, py] = [((i / 4) % width) / scale, Math.floor(i / 4 / width) / scale];
      const depth = Math.min(px - inner.x, inner.x + inner.width - px, py - inner.y, inner.y + inner.height - py);
      if (depth > 3) continue;
      const [p, q] = [luminance(x, i), luminance(y, i)];
      if ((Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05) >= 3) count += 1;
    }
    return count / (scale * scale);
  }, { first: before.toString("base64"), second: after.toString("base64"), clipWidth: clip.width, inner: box });
}

/** 초점 없는 모습과 키보드 초점(:focus-visible) 모습을 견준 링 넓이와, 1px 한 바퀴 넓이. */
async function ringArea(page: Page, control: Locator, focus = () => control.focus()): Promise<{ area: number; need: number }> {
  await control.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const box = await control.boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error("컨트롤이 보이지 않는다");
  const [left, top] = [Math.max(0, box.x - 8), Math.max(0, box.y - 8)];
  const clip = {
    x: left,
    y: top,
    width: Math.min(box.x + box.width + 8, viewport.width) - left,
    height: Math.min(box.y + box.height + 8, viewport.height) - top,
  };
  const before = await page.screenshot({ clip });
  // 키를 누른 뒤 주는 초점은 키보드로 옮긴 초점처럼 :focus-visible이다.
  await page.keyboard.press("Shift");
  await focus();
  await expect(control).toBeFocused();
  const after = await page.screenshot({ clip });
  const inner = { x: box.x - left, y: box.y - top, width: box.width, height: box.height };
  return { area: await strongChangesOnEdge(page, clip, inner, before, after), need: 2 * (box.width + box.height) };
}

/** 끝이 있는 애니메이션(탭 전환 등)이 멈춘 뒤에 잰다. */
function settle(page: Page): Promise<void> {
  return page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ).then(() => undefined),
  );
}

for (const theme of ["dark", "light"] as const) {
  test(`본문 바로가기로 상단 탐색을 건너뛰면 본문 둘레에 초점이 보인다 (${theme})`, async ({ page, browserName }) => {
    await page.addInitScript(value => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await settle(page);
    const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
    const main = page.locator("#workbench-main");
    const { area, need } = await ringArea(page, main, async () => {
      await page.locator('.tab-bar [role="tab"][aria-selected="true"]').focus();
      await page.keyboard.press(browserName === "webkit" ? "Shift+Alt+Tab" : "Shift+Tab");
      await expect(skip).toBeFocused();
      await expect(skip).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Enter");
    });
    expect(area).toBeGreaterThanOrEqual(need);
  });

  test(`모바일 홈 세션을 Tab과 Shift+Tab으로 탐색할 때 초점 링이 카드에 잘리지 않는다 (${theme})`, async ({ page, browserName }) => {
    await page.addInitScript(value => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await page.setViewportSize({ width: 320, height: 667 });
    await page.goto("/");
    await page.locator(".mobile-host-card button.primary").first().press("Enter");
    await expect(page.locator(".mobile-input textarea")).toBeEnabled();
    await page.locator(".mobile-terminal-header button").first().press("Enter");
    const row = page.locator(".mobile-session-open").first();
    await expect(row).toBeVisible();
    await settle(page);
    const manage = page.locator(".mobile-home > button");
    const { area, need } = await ringArea(page, row, async () => {
      await manage.focus();
      await page.keyboard.press(`Shift+${tab}`);
    });
    await page.keyboard.press(tab);
    await expect(manage).toBeFocused();
    expect(area).toBeGreaterThanOrEqual(need);
  });

  test(`창 메뉴와 닫기 사이를 Tab으로 오갈 때 초점 링 위아래가 잘리지 않는다 (${theme})`, async ({ page, browserName }) => {
    await page.addInitScript(value => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await settle(page);
    const menu = page.locator(".pane-menu");
    const close = page.locator(".pane-close");
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    for (const [from, to, key] of [[menu, close, tab], [close, menu, "Shift+" + tab]] as const) {
      const { area, need } = await ringArea(page, to, () => from.press(key));
      expect.soft(area).toBeGreaterThanOrEqual(need);
      const clipped = await to.evaluate(button => {
        const header = button.closest(".pane-header")!;
        const style = getComputedStyle(button);
        const edge = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const rect = button.getBoundingClientRect();
        const top = header.getBoundingClientRect().top + header.clientTop;
        return Math.max(top - rect.top + edge, rect.bottom + edge - top - header.clientHeight);
      });
      expect.soft(clipped, key).toBeLessThanOrEqual(0);
    }
  });

  test(`화살표로 이동한 비활성 탭의 초점 링과 Enter 선택 (${theme})`, async ({ page }) => {
    await page.addInitScript(value => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const tabs = page.getByRole("tab");
    await expect(tabs).toHaveCount(1);
    await page.getByTestId("new-tab-button").click();
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
    await settle(page);
    const { area, need } = await ringArea(page, tabs.first(), () => tabs.last().press("ArrowLeft"));
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    expect(area).toBeGreaterThanOrEqual(need);
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`따로 정한 초점 모양이 없는 컨트롤의 키보드 초점 링이 3:1 이상으로 한 바퀴 보인다 (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript((value) => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    await settle(page);

    const workbench: Array<[string, Locator]> = [
      ["탭", page.locator(".tab-bar [role='tab']").first()],
      ["탭 추가", page.locator(".tab-add")],
      ["새 AI 작업", page.locator(".new-mission-button")],
      ["셸 선택(채운 단추)", page.locator(".shell-picker-toggle")],
      ["호스트 선택", page.locator("select.host-select")],
      ["상태 표시줄 수치", page.locator(".strip-metrics")],
      ["AI 잔여량", page.locator(".strip-subscription-button")],
      ["관리 실행", page.locator(".strip-managed")],
    ];
    for (const [label, control] of workbench) {
      const { area, need } = await ringArea(page, control);
      expect.soft(area, label).toBeGreaterThanOrEqual(need);
    }

    await seedAndOpen(page, { agents: 2 });
    await settle(page);
    const mission: Array<[string, Locator]> = [
      ["작업 거르기", page.locator(".mission-filter-chip").first()],
      ["세부 탭", page.locator(".mission-detail-tab").first()],
      ["실행 제어", page.locator(".mission-control-button")],
      ["시간 안내(Tab으로 가는 그림)", page.locator(".mission-info-icon")],
    ];
    for (const [label, control] of mission) {
      const { area, need } = await ringArea(page, control);
      expect.soft(area, label).toBeGreaterThanOrEqual(need);
    }

    // 화면이 정한 초점 모양이 이긴다 — 작업 행은 행 안쪽 링(missions.css)이다.
    const row = page.locator(".mission-team-row").first();
    await page.keyboard.press("Shift");
    await row.focus();
    expect(await row.evaluate((el) => getComputedStyle(el).outlineOffset)).toBe("-2px");

    // 마우스로 누를 때는 링이 없다(:focus-visible이 아니다).
    const chip = page.locator(".mission-filter-chip").nth(1);
    await chip.click();
    expect(await chip.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
  });
}
