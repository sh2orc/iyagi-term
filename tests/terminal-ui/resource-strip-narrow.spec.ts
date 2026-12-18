import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 좁은 창의 아래 표시줄: 넘치는 항목을 글자 가운데서 자르던 것("NET ↓ 1.3")을 항목째 감춘다. CPU·RAM·Disk·NET
 * 순서로 남고, 평상시 압력 문구("· 압력 보통")는 1200px 이하에서 먼저 빠진다. 디스크 경고와 높은 압력은
 * 좁아도 남는다. 넓은 창은 예전 그대로다. 보이는 한 줄 상자는 글꼴 줄 높이보다 넉넉해 글자 위아래가 잘리지 않는다.
 */

type Segment = { label: string; state: "shown" | "hidden" | "cut"; extraShown: boolean };

/** 항목마다 다 보이는지(shown), 감춘 둘째 줄에 있는지(hidden), 잘려 보이는지(cut). */
function segments(page: Page, mutate = ""): Promise<Segment[]> {
  // mutate는 같은 작업 안에서 재기 전에 DOM을 바꾼다 — 1초마다 오는 표본이 React로 되돌리기 전에 잰다.
  return page.evaluate(`(() => {
    const box = document.querySelector(".strip-metrics").getBoundingClientRect();
    ${mutate}
    return Array.from(document.querySelectorAll(".strip-segment")).map((seg) => {
      const r = seg.getBoundingClientRect();
      const inside = r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5;
      const extra = seg.querySelector(".strip-extra");
      return {
        label: seg.querySelector(".strip-label").textContent,
        state: inside ? "shown" : r.top >= box.bottom - 0.5 ? "hidden" : "cut",
        extraShown: Boolean(extra) && getComputedStyle(extra).display !== "none" && extra.getBoundingClientRect().width > 0,
      };
    });
  })()`);
}

const shownLabels = (list: Segment[]) => list.filter((s) => s.state === "shown").map((s) => s.label);

async function open(page: Page, width: number, language: "ko" | "en"): Promise<void> {
  await page.setViewportSize({ width, height: 500 });
  await prepare(page);
  if (language === "en") await page.evaluate(`import("/src/i18n/index.ts").then((m) => m.useI18nStore.setState({ language: "en" }))`);
  // 첫 표본(CPU는 둘째 표본부터 값이 있다)이 들어와 글자 폭이 자리를 잡을 때까지.
  await expect.poll(async () => (await segments(page)).length).toBe(4);
  await expect(page.locator(".strip-segment").first()).not.toContainText("CPU —");
}

test("640×400에서 그래프를 열어도 터미널 하단과 그래프 조작부가 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  const screen = page.locator('.pane-body[data-phase="live"] .xterm-screen:not(.terminal-zoom-preview *)');
  await expect(screen).toBeVisible();
  await page.locator(".strip-metrics").click();
  const drawer = page.locator(".graph-drawer");
  const lastValue = drawer.locator(".graph-cell").last().locator("small");
  await expect(lastValue).toBeVisible();
  await expect(screen).toBeInViewport({ ratio: 1, timeout: 2000 });

  await drawer.locator(".graph-cell").first().hover();
  await page.mouse.wheel(0, 500);
  await expect(lastValue).toBeInViewport({ ratio: 1 });
  const header = drawer.locator(".drawer-header");
  await expect(header).toBeInViewport({ ratio: 1 });
  await header.getByRole("checkbox").uncheck();
  await header.getByRole("button").click();
  await expect(drawer).toHaveCount(0);
});

test("900px: 들어가지 않는 NET은 잘리지 않고 통째로 빠진다", async ({ page }) => {
  await open(page, 900, "ko");
  await expect.poll(async () => (await segments(page)).filter((s) => s.state === "cut")).toEqual([]);
  expect(shownLabels(await segments(page))).toEqual(["CPU", "RAM", "Disk"]);
});

test("640px 영어: CPU·RAM만 남고 평상시 압력 문구는 빠지며, 디스크 경고·높은 압력은 남는다", async ({ page }) => {
  await open(page, 640, "en");
  await expect.poll(async () => (await segments(page)).filter((s) => s.state === "cut")).toEqual([]);
  const narrow = await segments(page);
  expect(shownLabels(narrow)).toEqual(["CPU", "RAM"]);
  expect(narrow.filter((s) => s.label === "CPU" || s.label === "RAM").map((s) => s.extraShown)).toEqual([false, false]);

  // 디스크 여유가 하한 아래(strip-segment-critical)면 맨 앞으로 와 보이고, 압력이 높으면(quiet가 아니면) 문구가 남는다.
  const alarmed = await segments(page, `
    document.querySelectorAll(".strip-segment")[2].classList.add("strip-segment-critical");
    document.querySelectorAll(".strip-segment")[1].classList.remove("strip-segment-quiet");
  `);
  expect(alarmed.find((s) => s.label === "Disk")?.state).toBe("shown");
  expect(alarmed.find((s) => s.label === "RAM")?.extraShown).toBe(true);
  expect(alarmed.filter((s) => s.state === "cut")).toEqual([]);
});

// 앱에 든 나눔고딕코딩(글자가 제 글꼴 높이 밖까지 그려진다)과, 같은 글꼴의 줄 높이만 1.7em으로 키운 흉내
// (Noto Sans CJK 1.45em보다 크다 — WebKit은 ascent-override를 무시해 나눔고딕코딩과 같아진다).
const FONT_FACES = `
@font-face { font-family: "StripNanum"; src: url("/fonts/NanumGothicCoding-Regular.woff"); }
@font-face { font-family: "StripTall"; src: url("/fonts/NanumGothicCoding-Regular.woff"); ascent-override: 125%; descent-override: 45%; line-gap-override: 0%; }
`;

type Fit = { box: number; contentOver: number; centerOffset: number; clip: { x: number; y: number; width: number; height: number } };

/** 표시줄을 정적 복제본으로 띄워(1초 표본이 바꾸지 못하게) 그 글꼴로 첫 줄 글자가 상자에 드는지 잰다. */
function stripFit(page: Page, font: string): Promise<Fit> {
  return page.evaluate(async ({ font, faces }) => {
    document.getElementById("fit-probe")?.remove();
    const style = document.getElementById("fit-style") ?? document.head.appendChild(Object.assign(document.createElement("style"), { id: "fit-style" }));
    style.textContent = faces + (font ? `#fit-probe .resource-strip { font-family: ${font}; }` : "");
    const wrap = document.body.appendChild(Object.assign(document.createElement("div"), { id: "fit-probe" }));
    Object.assign(wrap.style, { position: "fixed", left: "0", top: "40px", width: "100%", zIndex: "9999", display: "flex", flexDirection: "column" });
    const footer = wrap.appendChild(document.querySelector("footer.resource-strip")!.cloneNode(true) as HTMLElement);
    const first = footer.querySelector(".strip-segment")!;
    // 아래로 내리는 g·j·p·q·y, 위로 솟는 Å, 한글, 화살표.
    first.childNodes[1].textContent = " Ågjpqy 12코어 ↓↑";
    await document.fonts.ready;
    const metrics = footer.querySelector(".strip-metrics")!;
    const box = metrics.getBoundingClientRect();
    let contentOver = 0;
    for (const seg of footer.querySelectorAll<HTMLElement>(".strip-segment")) {
      // 둘째 줄로 넘긴 항목은 원래 감추는 것이다 — 겉보기 비교에서 빼려 숨긴다.
      if (seg.getBoundingClientRect().top >= box.bottom - 0.5) { seg.style.visibility = "hidden"; continue; }
      const walker = document.createTreeWalker(seg, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) contentOver = Math.max(contentOver, box.top - r.top, r.bottom - box.bottom);
      }
    }
    const label = document.createRange();
    label.selectNodeContents(first.querySelector(".strip-label")!);
    const text = label.getBoundingClientRect();
    const outer = footer.getBoundingClientRect();
    const inner = { top: outer.top + footer.clientTop, height: footer.clientHeight };
    const firstBox = first.getBoundingClientRect();
    return {
      box: box.height,
      contentOver,
      centerOffset: Math.abs(text.top + text.height / 2 - (inner.top + inner.height / 2)),
      clip: { x: firstBox.left, y: outer.top, width: firstBox.width, height: outer.height },
    };
  }, { font, faces: FONT_FACES });
}

test("줄 높이가 다른 글꼴에서도 첫 줄 글자의 위아래가 잘리지 않고 표시줄 가운데에 있다", async ({ page }) => {
  await open(page, 1280, "ko");
  for (const font of ["", `"StripNanum"`, `"StripTall"`]) {
    const fit = await stripFit(page, font);
    // 글꼴이 정한 글자 영역(ascent+descent)이 상자 안이다 — 15px 상자는 StripTall에서 3px 넘쳤다.
    expect(fit.contentOver, `${font || "기본 글꼴"} 글자 영역`).toBeLessThanOrEqual(0.5);
    expect(fit.centerOffset, `${font || "기본 글꼴"} 세로 가운데`).toBeLessThanOrEqual(1);
    // 실제로 그려진 글자: 상자의 잘라내기를 꺼도 그림이 같아야 한다 — 15px 상자는 나눔고딕코딩 글자를 잘랐다.
    const clipped = await page.screenshot({ clip: fit.clip });
    await page.locator("#fit-probe .strip-metrics").evaluate((el) => { (el as HTMLElement).style.overflow = "visible"; });
    expect(clipped.equals(await page.screenshot({ clip: fit.clip })), `${font || "기본 글꼴"} 글자 잘림`).toBe(true);
  }
});

test("넓은 창은 예전 그대로 네 항목과 압력 문구를 모두 보인다", async ({ page }) => {
  await open(page, 1280, "en");
  const wide = await segments(page);
  expect(shownLabels(wide)).toEqual(["CPU", "RAM", "Disk", "NET"]);
  expect(wide.filter((s) => s.label === "CPU" || s.label === "RAM").map((s) => s.extraShown)).toEqual([true, true]);
});
