import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 빈 탭(Cmd+T·탭 막대 +·탭이 없을 때)은 열리면서 "새 터미널" 단추에 초점을 준다(focusTerminal.ts) — Enter로 바로 셸을
 * 연다. 이 화면 단추에는 앱 초점 규칙이 없어 엔진 기본 테두리가 단추 채움색 위에 얇게 그려졌고, 초점 전후 화소 대비가
 * WebKit 밝은 테마 2.01:1·어두운 테마 2.65:1, Chrome 어두운 테마 2.92:1로 3:1에 못 미쳤다. 설정·종료·정보 대화상자처럼
 * 2px accent 실선을 단추 바깥에 띄워 그린다(emptyProject.css) — 테두리 양옆이 화면 배경이다. 체크 상자는 앱 공통 규칙이다.
 */

type Ring = { label: string; visible: boolean; style: string; width: number; offset: number; ratio: number };

/** 초점을 가진 빈 탭 컨트롤의 테두리와, 그 둘레 배경(배경색을 가진 가장 가까운 조상)과의 대비. 빈 탭 밖이면 null. */
function focusedRing(page: Page): Promise<Ring | null> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !el.closest(".empty-project")) return null;
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (color: string) => {
      const [r, g, b] = (color.match(/[\d.]+/g) ?? []).map(Number);
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    let around = "";
    for (let node = el.parentElement; node && !around; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (color !== "transparent" && !/,\s*0\)$/.test(color)) around = color;
    }
    const style = getComputedStyle(el);
    const [a, b] = [luminance(style.outlineColor), luminance(around)];
    return {
      label: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 24),
      visible: el.matches(":focus-visible"),
      style: style.outlineStyle,
      width: parseFloat(style.outlineWidth),
      offset: parseFloat(style.outlineOffset),
      ratio: Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100,
    };
  });
}

type Rect = { x: number; y: number; width: number; height: number };

/**
 * 같은 영역(clip)의 두 화면(PNG)에서, 컨트롤 자신(inside, clip 기준)을 뺀 둘레의 대비가 3:1 이상 바뀐 넓이(CSS px²)
 * — 테두리가 실제로 그려졌는가. 컨트롤 안(글자·채움)은 글꼴 적재 같은 다른 변화가 섞이므로 세지 않는다.
 */
function strongChangesAround(page: Page, clip: Rect, inside: Rect, before: Buffer, after: Buffer): Promise<number> {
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
      const within = px >= inner.x - 1 && px <= inner.x + inner.width + 1 && py >= inner.y - 1 && py <= inner.y + inner.height + 1;
      const [p, q] = [luminance(x, i), luminance(y, i)];
      if (!within && (Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05) >= 3) count += 1;
    }
    return count / (scale * scale);
  }, { first: before.toString("base64"), second: after.toString("base64"), clipWidth: clip.width, inner: inside });
}

for (const theme of ["dark", "light"] as const) {
  test(`키보드로 연 빈 탭의 초점 테두리가 둘레와 3:1 이상으로 보인다 (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript((value) => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
    }, theme);
    await prepare(page);
    const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.locator(".xterm-helper-textarea").first().focus();
    await page.keyboard.press(darwin ? "Meta+t" : "Control+Shift+t");
    const primary = page.locator(".empty-project .empty-actions .primary");
    await expect(primary).toBeFocused();
    await expect(page.locator(".empty-cli-card").first()).toBeVisible();

    // 탭 전환 애니메이션(tab-slide-next, 150ms)이 끝난 뒤에 잰다 — 그동안 화면이 옆으로 미끄러지며 흐리다.
    await page.locator(".split-scroll").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => undefined));
    const box = await primary.boundingBox();
    if (!box) throw new Error("새 터미널 단추가 보이지 않는다");
    const clip = { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 16 };
    const focused = await page.screenshot({ clip });

    // 앱이 초점을 준 단추부터 빈 탭을 벗어날 때까지 Tab으로 이동한다.
    const rings: Ring[] = [];
    for (let ring = await focusedRing(page); ring && rings.length < 12; ring = await focusedRing(page)) {
      rings.push(ring);
      await page.keyboard.press("Tab");
    }
    expect(await focusedRing(page), "Tab으로 빈 탭을 벗어난다").toBeNull();
    expect(rings[0]?.label).toBe("새 터미널");
    for (const ring of rings) {
      expect.soft(ring, ring.label).toMatchObject({ visible: true, style: "solid" });
      expect.soft(ring.width, ring.label).toBeGreaterThanOrEqual(2);
      // 바깥에 띄워 그려야 둘레가 단추 채움색이 아니라 화면 배경이다.
      expect.soft(ring.offset, ring.label).toBeGreaterThanOrEqual(1);
      expect.soft(ring.ratio, ring.label).toBeGreaterThanOrEqual(3);
    }

    // 초점이 빈 탭을 떠난 모습과 비교해, 단추 둘레에서 3:1 이상 바뀐 넓이가 한 바퀴 이상이다(잘리거나 흐리지 않다).
    const unfocused = await page.screenshot({ clip });
    const inside = { x: 8, y: 8, width: box.width, height: box.height };
    expect(await strongChangesAround(page, clip, inside, focused, unfocused)).toBeGreaterThanOrEqual(2 * (box.width + box.height + 20));
  });
}

test("빈 탭의 AI 작업 목록 버튼은 통합 관제와 구분해 검색을 안내하고 목록을 연다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  await page.getByTestId("new-tab-button").press("Enter");
  const guide = page.getByTestId("empty-mission-card");
  const fleet = guide.getByRole("button", { name: "통합 관제" });
  const list = guide.getByRole("button", { name: "AI 작업 목록" });
  await expect(fleet).toHaveAccessibleDescription(/통합 관제에서 작업을 선택하면/);
  await fleet.press("Tab");
  await expect(list).toBeFocused();
  await expect(list).toHaveAccessibleDescription("제목·저장소 검색");
  await list.press("Enter");
  const dialog = page.getByRole("dialog", { name: "AI 작업 목록" });
  await expect(dialog.getByRole("searchbox", { name: "제목·저장소 검색" })).toBeFocused();
});

test("빈 탭에서 키보드로 CLI 자율 권한을 끄고 선택한 도구를 한 번 실행한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live] .xterm-helper-textarea:focus")).toHaveCount(1);
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  const launches = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const calls: string[][] = [];
    client.workloadLaunch = request => {
      calls.push([request.program, ...request.argv]);
      return launch(request);
    };
    return calls;
  });

  await page.keyboard.press(mac ? "Meta+t" : "Control+Shift+t");
  const empty = page.locator(".empty-project");
  await expect(empty.getByRole("button", { name: "새 터미널" })).toBeFocused();
  const card = empty.getByRole("button", { name: "codex 관리 실행" });
  await expect(card).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(empty.getByRole("button", { name: "관리 실행", exact: true })).toBeFocused();
  for (let i = 0; i < 10 && !(await card.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(card).toBeFocused();
  await page.keyboard.press("Tab");
  const permission = empty.locator('[data-setting-id="codexFullAutonomy"] input');
  await expect(permission).toBeFocused();
  await expect(permission).toBeChecked();
  await page.keyboard.press("Space");
  await expect(permission).not.toBeChecked();
  await page.keyboard.press("Shift+Tab");
  await expect(card).toBeFocused();
  const program = await card.getAttribute("title");
  await page.keyboard.press("Enter");
  await expect.poll(() => launches.jsonValue()).toEqual([[program]]);
});
