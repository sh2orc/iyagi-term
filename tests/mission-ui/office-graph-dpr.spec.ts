import { expect, test, type Page } from "@playwright/test";
import { prepare, seedAndOpen } from "./helpers";

// AI 오피스 "3D 작업 흐름"의 좌석은 WebGL로 그려 캔버스에 옮기고, CSS가 그 캔버스를 그래프 영역(너비 680–1020px)에
// 맞춰 늘린다. 버퍼가 기기 픽셀보다 작으면 선명한 SVG 연결선과 글자 옆에서 좌석만 흐리게 보인다.

/** AI 오피스에서 그래프를 연다. `drawing`은 지금 캔버스에 그려진 그림과 CSS 배치를 읽는다. */
async function openGraph(page: Page) {
  await prepare(page);
  test.skip(!await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2")),
    "WebGL2가 없으면 SVG 대체 그림을 쓴다");
  await seedAndOpen(page, { agents: 6 });
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).click();
  const toggle = page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" });
  const graph = page.locator(".office-graph");
  const drawing = () => graph.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    let painted = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) painted++;
    const box = canvas.getBoundingClientRect();
    const area = canvas.closest(".office-graph")!.getBoundingClientRect();
    const label = canvas.closest(".office-graph")!.querySelector('button[aria-pressed="true"]')!.getBoundingClientRect();
    return {
      painted, width: canvas.width, height: canvas.height, cssWidth: box.width, cssHeight: box.height,
      fillsGraph: box.width === area.width && box.height === area.height, ratio: devicePixelRatio,
      label: [label.left - area.left, label.top - area.top, label.width, label.height].map(Math.round).join(" "),
    };
  });
  await toggle.click();
  await expect.poll(async () => (await drawing()).painted).toBeGreaterThan(0);
  return { toggle, graph, drawing };
}

for (const dpr of [1, 2]) {
  test.describe(`3D 작업 흐름, 화면 배율 ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });

    test("좌석을 기기 픽셀에 맞는 해상도로 그리고 배치는 그대로 둔다", async ({ page }) => {
      const { toggle, graph, drawing } = await openGraph(page);
      const first = await drawing();
      expect(first.ratio).toBe(dpr);
      expect(first).toMatchObject({ width: 960 * dpr, height: 500 * dpr, fillsGraph: true });
      // CSS 배치는 배율과 무관하다.
      expect(first.cssWidth).toBeGreaterThanOrEqual(680);
      expect(first.cssWidth).toBeLessThanOrEqual(1020);
      expect(first.cssWidth / first.cssHeight).toBeCloseTo(960 / 500, 1);
      // 버퍼 픽셀이 기기 픽셀의 90% 이상이다. 배율 2에서 960×500으로 그리면 47%다.
      expect(first.width / (first.cssWidth * dpr)).toBeGreaterThanOrEqual(0.9);
      await expect(graph.locator('button[aria-pressed="true"]')).toBeVisible();

      // 닫았다 다시 열어도 같은 해상도로 같은 그림을 그린다.
      await toggle.click();
      await expect(graph).toHaveCount(0);
      await toggle.click();
      await expect.poll(async () => (await drawing()).painted).toBe(first.painted);
      expect(await drawing()).toMatchObject({ width: first.width, height: first.height, cssWidth: first.cssWidth });
    });
  });
}

test("3D 작업 흐름을 연 채 화면 배율이 1↔2로 바뀌면 선택을 바꾸지 않아도 해상도를 맞춘다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "실행 중 화면 배율 변경은 Chromium의 CDP로만 흉내 낼 수 있다");
  const { drawing } = await openGraph(page);
  const first = await drawing();
  expect(first).toMatchObject({ ratio: 1, width: 960, height: 500, fillsGraph: true });

  // 창을 다른 배율의 모니터로 옮긴 것처럼 배율만 바꾼다. CDP는 창 크기도 한 번 바뀌어야 해상도 변경을
  // 페이지에 알리므로 너비를 1px 늘렸다가 되돌린다. 그 밖의 조작(선택, 데이터)은 없다.
  const cdp = await page.context().newCDPSession(page);
  const size = page.viewportSize()!;
  const moveToDisplay = async (deviceScaleFactor: number) => {
    for (const width of [size.width + 1, size.width]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { height: size.height, width, deviceScaleFactor, mobile: false });
    }
  };

  await moveToDisplay(2);
  await expect.poll(async () => (await drawing()).width).toBe(1920);
  const sharp = await drawing();
  expect(sharp).toMatchObject({
    ratio: 2, height: 1000, fillsGraph: true, cssWidth: first.cssWidth, cssHeight: first.cssHeight, label: first.label,
  });
  expect(sharp.painted).toBeGreaterThan(first.painted * 3);

  await moveToDisplay(1);
  await expect.poll(async () => (await drawing()).width).toBe(960);
  // 처음과 같은 해상도, 같은 그림, 같은 배치로 돌아온다.
  expect(await drawing()).toEqual(first);
});

/**
 * WebKit에는 실행 중에 배율을 바꿀 수단이 없다(위의 CDP는 Chromium 전용). 창을 다른 배율의 모니터로 옮길 때 브라우저가
 * 페이지에 알리는 것 — `devicePixelRatio`와 `(resolution: Ndppx)` 질의의 change 신호 — 만 페이지 안에서 흉내 내고,
 * 그리기는 엔진이 한다. `frames`는 그래프 캔버스에 옮겨 그린 횟수다.
 */
async function mockDisplay(page: Page) {
  await page.addInitScript(() => {
    type Query = { ratio: number; listeners: { run: () => void; once: boolean }[] };
    const display = { ratio: 1, frames: 0, queries: [] as Query[] };
    Object.assign(window, { __display: display });
    Object.defineProperty(window, "devicePixelRatio", { get: () => display.ratio, configurable: true });
    const real = window.matchMedia.bind(window);
    window.matchMedia = ((media: string) => {
      const density = /^\(resolution: ([\d.]+)dppx\)$/.exec(media);
      if (!density) return real(media);
      const query: Query = { ratio: Number(density[1]), listeners: [] };
      display.queries.push(query);
      return {
        media,
        addEventListener(_: string, run: () => void, options?: { once?: boolean }) { query.listeners.push({ run, once: !!options?.once }); },
        removeEventListener(_: string, run: () => void) { query.listeners = query.listeners.filter(listener => listener.run !== run); },
      } as unknown as MediaQueryList;
    }) as typeof window.matchMedia;
    const drawImage = CanvasRenderingContext2D.prototype.drawImage as (...args: unknown[]) => void;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      if (this.canvas.closest(".office-graph")) display.frames += 1;
      drawImage.apply(this, args);
    } as typeof CanvasRenderingContext2D.prototype.drawImage;
  });
  type Display = { ratio: number; frames: number; queries: { ratio: number; listeners: { run: () => void; once: boolean }[] }[] };
  return {
    frames: () => page.evaluate(() => (window as unknown as { __display: Display }).__display.frames),
    /** 답이 달라진 질의에만 change를 알린다 — 브라우저처럼. */
    moveTo: (ratio: number) => page.evaluate(next => {
      const display = (window as unknown as { __display: Display }).__display;
      const previous = display.ratio;
      display.ratio = next;
      for (const query of [...display.queries]) {
        if ((query.ratio === previous) === (query.ratio === next)) continue;
        const fired = query.listeners;
        query.listeners = fired.filter(listener => !listener.once);
        fired.forEach(listener => listener.run());
      }
    }, ratio),
  };
}

test("해상도 질의의 change 신호가 오면 버퍼를 그 배율에 맞추고, 상한 2배를 넘는 변경에는 다시 그리지 않는다 (신호 모의, WebKit 포함)", async ({ page }) => {
  const display = await mockDisplay(page);
  const { drawing } = await openGraph(page);
  const first = await drawing();
  expect(first).toMatchObject({ ratio: 1, width: 960, height: 500, fillsGraph: true });
  const opened = await display.frames();

  await display.moveTo(2);
  const sharp = await drawing();
  expect(sharp).toMatchObject({
    ratio: 2, width: 1920, height: 1000, fillsGraph: true, cssWidth: first.cssWidth, cssHeight: first.cssHeight, label: first.label,
  });
  expect(sharp.painted).toBeGreaterThan(first.painted * 3);
  expect(await display.frames()).toBe(opened + 1);

  // 상한: 배율 3에서도 버퍼는 2배 그대로이고, 다시 그리지 않는다.
  await display.moveTo(3);
  expect(await drawing()).toEqual({ ...sharp, ratio: 3 });
  expect(await display.frames()).toBe(opened + 1);

  // 처음과 같은 해상도, 같은 그림, 같은 배치로 돌아온다. 3에서 돌아오려면 3의 질의를 새로 듣고 있어야 한다.
  await display.moveTo(1);
  expect(await drawing()).toEqual(first);
  expect(await display.frames()).toBe(opened + 2);
});

test("3D 작업 흐름을 연 채 WebGL 컨텍스트를 잃었다가 돌려받으면 닫았다 열지 않아도 좌석 그림이 돌아온다", async ({ page }) => {
  type Probe = { made: WebGL2RenderingContext[]; copies: number; lose?: WEBGL_lose_context };
  // 그래프의 WebGL 컨텍스트는 화면에 없는 캔버스에 있다. 만들어지는 컨텍스트와, 그래프 캔버스로 옮겨 그린 횟수를 적어 둔다.
  await page.addInitScript(() => {
    const probe: Probe = ((window as unknown as { __graph: Probe }).__graph = { made: [], copies: 0 });
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      const context = (getContext as (...all: unknown[]) => unknown).apply(this, args);
      if (args[0] === "webgl2" && context) probe.made.push(context as WebGL2RenderingContext);
      return context;
    } as typeof getContext;
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      if (this.canvas.closest(".office-graph")) probe.copies++;
      return (drawImage as (...all: unknown[]) => void).apply(this, args);
    } as typeof drawImage;
  });
  const { graph, drawing } = await openGraph(page);
  const sharp = await drawing();
  const seats = await graph.locator("button[aria-pressed]").count();
  const state = () => page.evaluate(() => {
    const { made, copies } = (window as unknown as { __graph: Probe }).__graph;
    return { contexts: made.length, copies };
  });
  const opened = await state();
  const context = (act: "lose" | "restore") => page.evaluate(act => new Promise<void>(done => {
    const probe = (window as unknown as { __graph: Probe }).__graph;
    if (act === "restore") {
      probe.lose!.restoreContext();
      return done();
    }
    const shown = document.querySelector<HTMLCanvasElement>(".office-graph canvas")!;
    const gl = probe.made.find(gl => !(gl.canvas as HTMLCanvasElement).isConnected && gl.canvas.width === shown.width)!;
    probe.lose = gl.getExtension("WEBGL_lose_context")!;
    // 브라우저는 손실 이벤트를 끝까지 전한 뒤에야 복원을 받아 준다. 그 작업이 끝난 뒤에 돌아온다.
    gl.canvas.addEventListener("webglcontextlost", () => setTimeout(done), { once: true });
    probe.lose.loseContext();
  }), act);

  // 잃은 동안에는 좌석마다 원 하나인 대체 그림을 보여 주고, 캔버스는 제자리에 숨겨 둔다.
  await context("lose");
  await expect(graph.locator("svg circle")).toHaveCount(seats);
  await expect(graph.locator("canvas")).toBeHidden();
  await expect(graph.locator("canvas")).toHaveCount(1);

  // 돌려받으면 그래프를 닫지 않은 채, 새 컨텍스트를 만들지 않고, 한 번 다시 그려 잃기 전과 같은 그림을 보여 준다.
  await context("restore");
  await expect(graph.locator("canvas")).toBeVisible();
  await expect(graph.locator("svg circle")).toHaveCount(0);
  expect(await drawing()).toEqual(sharp);
  expect(await state()).toEqual({ contexts: opened.contexts, copies: opened.copies + 1 });
});
