import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * macOS 손쉬운 사용의 "대비 증가"를 켜면 WebKit은 `prefers-contrast: more`를 낸다. 앱 테두리 색(--border)은 바깥 배경과
 * 1.2~1.5:1이라 입력 칸·선택 상자·단추의 경계가 거의 보이지 않았고, 이 설정을 켜도 그대로였다. 이제 대비 증가에서는
 * 컨트롤의 테두리만 흐린 글자색(--fg-muted)을 써서 3:1을 넘는다. 그러면 강조색·위험 색 테두리와 명도가 거의 같아지므로
 * 테두리 색으로만 보이던 눌림·오류는 한 겹 더 굵어지고 초점은 링이 생긴다. 사용량 단추 안 잔여량 막대는 --border로 바탕을 칠하므로
 * 바탕을 비우고 테두리만 그려 채움과 구별한다. pane·카드 같은 컨트롤 밖 테두리와 기본 설정의 모습은 그대로다
 * (src/app/increaseContrast.css).
 */

type Measure = {
  /** 팔레트 규칙(workbench.css)이 이 테마에 정한 --border 색과, 컨트롤 밖(pane·카드·구분선)에서 지금 쓰는 --border 색. */
  declared: string;
  palette: string;
  /** 테두리가 자기 --border 색인 보이는 컨트롤(라디오를 감춘 자동 입력 화면의 선택 알약 포함): 테두리 색과, 그 테두리와 바깥 배경의 대비. */
  controls: { label: string; color: string; ratio: number }[];
  /** 사용량 단추 안 잔여량 막대: 채움과 빈 부분의 대비, 막대 경계와 단추 배경의 대비, 막대 바탕색. */
  gauges: { fillVsEmpty: number; edgeVsButton: number; track: string }[];
};

function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    type Rgba = { r: number; g: number; b: number; a: number };
    const parse = (color: string): Rgba => {
      const [r, g, b, a] = (color.match(/[\d.]+/g) ?? ["0", "0", "0", "0"]).map(Number);
      const scale = color.startsWith("color(") ? 255 : 1; // color-mix()의 계산값은 color(srgb 0~1 0~1 0~1)이다
      return { r: r * scale, g: g * scale, b: b * scale, a: a ?? 1 };
    };
    const over = (top: Rgba, below: Rgba): Rgba => ({
      r: top.r * top.a + below.r * (1 - top.a),
      g: top.g * top.a + below.g * (1 - top.a),
      b: top.b * top.a + below.b * (1 - top.a),
      a: 1,
    });
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (c: Rgba) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
    const ratio = (x: Rgba, y: Rgba) => {
      const [p, q] = [luminance(x), luminance(y)];
      return Math.round(((Math.max(p, q) + 0.05) / (Math.min(p, q) + 0.05)) * 100) / 100;
    };
    /** 요소 바깥의 배경: 조상 배경을 불투명해질 때까지 겹친다. */
    const behind = (el: Element): Rgba => {
      const layers: Rgba[] = [];
      for (let node = el.parentElement; node; node = node.parentElement) {
        const color = parse(getComputedStyle(node).backgroundColor);
        if (color.a > 0) layers.push(color);
        if (color.a >= 1) break;
      }
      return layers.reduceRight<Rgba>((base, layer) => over(layer, base), { r: 255, g: 255, b: 255, a: 1 });
    };
    /** 색 문자열을 rgb()로 바꾼다. */
    const resolve = (value: string) => {
      const probe = document.createElement("i");
      probe.style.color = value;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const paletteRule = document.documentElement.dataset.theme === "light" ? ':root[data-theme="light"]' : ":root";
    let declared = "";
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule instanceof CSSStyleRule && rule.selectorText === paletteRule && rule.style.getPropertyValue("--border")) {
          declared = resolve(rule.style.getPropertyValue("--border").trim());
        }
      }
    }

    const controls: Measure["controls"] = [];
    for (const el of Array.from(document.querySelectorAll("button, input, select, textarea, [role=tab], .automation-segmented label"))) {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (box.width < 4 || box.height < 4 || style.visibility === "hidden") continue;
      if (style.borderTopStyle === "none" || parseFloat(style.borderTopWidth) < 1) continue;
      if (style.borderTopColor !== resolve(style.getPropertyValue("--border"))) continue;
      const label = `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} ${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 16)}`;
      controls.push({ label, color: style.borderTopColor, ratio: ratio(over(parse(style.borderTopColor), behind(el)), behind(el)) });
    }

    const gauges: Measure["gauges"] = [];
    for (const bar of Array.from(document.querySelectorAll(".strip-subscription-button .strip-quota-bar"))) {
      const around = behind(bar);
      const style = getComputedStyle(bar);
      const empty = over(parse(style.backgroundColor), around);
      const fill = over(parse(getComputedStyle(bar.firstElementChild as Element).backgroundColor), empty);
      // 막대 경계는 안쪽 그림자(대비 증가)가 있으면 그 색, 없으면 막대 바탕색이다.
      const edge = style.boxShadow.match(/rgba?\([^)]*\)/)?.[0] ?? style.backgroundColor;
      gauges.push({ fillVsEmpty: ratio(fill, empty), edgeVsButton: ratio(over(parse(edge), around), around), track: style.backgroundColor });
    }
    return { declared, palette: resolve("var(--border)"), controls, gauges };
  });
}

/**
 * 사용량 단추 안 잔여량 막대 두 개(보통·부족). 모의 데몬에는 구독 사용량이 없어 QuotaGauges와 같은 마크업을 넣는다
 * — 막대 바탕은 단추가 물려주는 --border를 쓰므로 단추 안이어야 한다.
 */
async function addGauges(page: Page): Promise<void> {
  await page.locator(".strip-subscription-button").evaluate((button) => {
    for (const [remaining, low] of [[64, false], [12, true]] as const) {
      const gauge = document.createElement("span");
      gauge.className = low ? "strip-quota strip-quota-low" : "strip-quota";
      gauge.innerHTML = `<span class="strip-label">5h</span><span class="strip-quota-bar" aria-hidden="true">`
        + `<span class="strip-quota-fill" style="width: ${remaining}%"></span></span><span class="strip-quota-value">${remaining}%</span>`;
      button.append(gauge);
    }
  });
}

function openSettings(page: Page, group: string): Promise<void> {
  return page.evaluate((value) => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openSettings(value)), group);
}

function openAutomation(page: Page): Promise<void> {
  return page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openAutomation()));
}

function expectRaised(result: Measure, where: string): void {
  for (const control of result.controls) {
    expect.soft(control.ratio, `${where}: ${control.label} 테두리와 바깥 배경`).toBeGreaterThanOrEqual(3);
  }
  for (const gauge of result.gauges) {
    expect.soft(gauge.fillVsEmpty, `${where}: 잔여량 막대 채움과 빈 부분`).toBeGreaterThanOrEqual(3);
    expect.soft(gauge.edgeVsButton, `${where}: 잔여량 막대 경계와 단추 배경`).toBeGreaterThanOrEqual(3);
  }
}

function expectDefault(result: Measure, where: string): void {
  for (const control of result.controls) expect.soft(control.color, `${where}: ${control.label} 테두리`).toBe(result.declared);
  for (const gauge of result.gauges) expect.soft(gauge.track, `${where}: 잔여량 막대 바탕`).toBe(result.declared);
}

/** 강조색 초점 링의 굵기(px) — 없으면 0. 테두리도 함께 강조색이 되므로 그 색과 견준다. */
function ring(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return style.outlineStyle === "solid" && style.outlineColor === style.borderTopColor ? parseFloat(style.outlineWidth) : 0;
  });
}

/** 테두리 굵기(px) — 테두리와 같은 색으로 바로 바깥에 두른 그림자까지 더한다. */
function edge(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    const style = getComputedStyle(el);
    const shadow = style.boxShadow.match(/^(rgba?\([^)]*\)) 0px 0px 0px (\d+)px$/);
    return parseFloat(style.borderTopWidth) + (shadow?.[1] === style.borderTopColor ? Number(shadow[2]) : 0);
  });
}

// 모드마다 페이지를 새로 연다: Playwright WebKit은 실행 중에 바꾼 대비 에뮬레이션을 matchMedia에만 반영하고,
// 이미 그려진 요소의 계산 스타일은 다시 계산하지 않았다.
for (const theme of ["dark", "light"] as const) {
  test(`동시 입력 단추의 켜짐과 꺼짐이 구별되고 다시 끄면 원래 모습으로 돌아온다 (${theme})`, async ({ page, browserName }) => {
    // Chromium에서 강제 색상을 재현하고, 이 모드를 지원하지 않는 WebKit에서는 기본 표시를 확인한다.
    const forced = browserName === "chromium";
    await page.emulateMedia({ colorScheme: theme, forcedColors: forced ? "active" : "none" });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(forced);

    const toggle = page.locator(".broadcast-toggle");
    const appearance = async (pressed: boolean) => {
      await page.mouse.move(0, 0);
      await expect(toggle).toHaveAttribute("aria-pressed", String(pressed));
      return toggle.screenshot();
    };
    const off = await appearance(false);
    const box = await toggle.boundingBox();
    await toggle.click();
    expect((await appearance(true)).equals(off)).toBe(false);
    expect(await toggle.boundingBox()).toEqual(box);

    // 동시 입력은 켜 둔 채 강제 색상만 해제해 일반 테마의 테두리가 돌아오는지 확인한다.
    if (forced) {
      await expect(toggle).toHaveCSS("border-top-style", "double");
      await expect(toggle).toHaveCSS("border-top-width", "3px");
      await page.emulateMedia({ colorScheme: theme, forcedColors: "none" });
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).toHaveCSS("border-top-style", "solid");
    await expect(toggle).toHaveCSS("border-top-width", "1px");

    if (forced) await page.emulateMedia({ colorScheme: theme, forcedColors: "active" });
    await toggle.click();
    expect((await appearance(false)).equals(off)).toBe(true);
  });

  for (const contrast of ["more", "no-preference"] as const) {
    const mode = contrast === "more" ? "대비 증가" : "기본";
    test(`${mode}: 컨트롤 테두리와 잔여량 막대 (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.addInitScript((value) => {
        localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
      }, theme);
      await page.emulateMedia({ contrast });
      await prepare(page);
      await addGauges(page);

      const main = await measure(page);
      expect(main.declared, "팔레트 규칙을 찾는다").toMatch(/^rgb/);
      expect(main.gauges).toHaveLength(2);
      // 대비 증가에서도 컨트롤 밖은 그대로다 — 고정색인 포커스된 pane 테두리 등이 둘레보다 흐려 보이지 않게.
      expect.soft(main.palette, "컨트롤 밖의 --border").toBe(main.declared);

      const results: [string, Measure][] = [["메인", main]];
      for (const group of ["general", "terminal"]) {
        await openSettings(page, group);
        await expect(page.locator(".settings-search")).toBeVisible();
        results.push([`설정 ${group}`, await measure(page)]);
      }
      await openAutomation(page);
      await expect(page.locator(".automation-segmented label").first()).toBeVisible();
      const automation = await measure(page);
      expect(automation.controls.some((control) => control.label.startsWith("label")), "선택 알약도 쟀다").toBe(true);
      results.push(["자동 입력", automation]);
      // 빈 통과를 막는다: 테두리가 --border인 컨트롤을 충분히 쟀다.
      expect(results.reduce((sum, [, result]) => sum + result.controls.length, 0)).toBeGreaterThanOrEqual(5);
      for (const [where, result] of results) (contrast === "more" ? expectRaised : expectDefault)(result, where);
    });

    test(`${mode}: 테두리 색으로 보이던 초점·오류·눌림의 굵기 (${theme})`, async ({ page }) => {
      const [ringWidth, marked] = contrast === "more" ? [2, 2] : [0, 1];
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.addInitScript((value) => {
        localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme: value }, version: 0 }));
      }, theme);
      await page.emulateMedia({ contrast });
      await prepare(page);
      await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();

      await openAutomation(page);
      const every = page.locator("#automation-every");
      const unit = page.locator(".automation-duration:has(#automation-every) select");
      await page.locator('label:has(input[name="automation-trigger"][value="every"])').click();
      for (const [field, other] of [[every, unit], [unit, every]] as const) {
        await field.focus();
        await expect(field).toBeFocused();
        expect.soft(await ring(field), "초점인 칸의 링").toBe(ringWidth);
        expect.soft(await ring(other), "초점이 없는 칸의 링").toBe(0);
      }
      // 간격 5초는 허용 범위(10초~7일) 밖이다 — 초점이 떠난 뒤에도 오류 칸으로 남는다.
      await every.fill("5");
      await unit.selectOption("s");
      await page.locator(".automation-form button[type=submit]").click();
      await expect(every).toHaveAttribute("aria-invalid", "true");
      await every.evaluate((el) => (el as HTMLElement).blur());
      expect.soft(await edge(every), "오류 칸").toBe(marked);
      expect.soft(await edge(unit), "오류가 없는 칸").toBe(1);

      await page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "mission-list" })));
      const filters = page.locator(".mission-list-filters button");
      expect.soft(await edge(filters.and(page.locator('[aria-pressed="true"]')).first()), "눌린 필터").toBe(marked);
      expect.soft(await edge(filters.and(page.locator('[aria-pressed="false"]')).first()), "눌리지 않은 필터").toBe(1);
    });
  }
}
