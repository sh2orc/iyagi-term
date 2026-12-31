import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "./helpers";

// AI 오피스 "3D 작업 흐름"의 좌석은 책상 그림 아래의 이름표(높이 31–35px)로만 고른다. 터치 화면에서는 보이는 이름표를
// 그대로 둔 채 누를 수 있는 영역만 자기 책상 쪽(위)으로 44px까지 넓힌다. 같은 열의 좌석은 그래프가 가장 좁을 때
// 85px 간격이라, 넓힌 영역이 이웃 좌석에 닿으면 어느 좌석이 골라질지 모호해진다.

// headless Chromium은 기본 인자 `--hide-scrollbars`로 스크롤 막대를 없앤다. 막대가 있는 화면을 재려고 그 인자를 뺀다
// (launchOptions는 파일 맨 위에서만 바꿀 수 있다).
test.use({ hasTouch: true, launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const TARGET = 44;
// 이웃한 두 좌석 사이에 어느 좌석도 아닌 띠가 이만큼은 남아야 한다(WCAG 2.5.8의 최소 간격).
const BAND = 24;

/** 작업 3이 선행 2개·후속 5개를 가진 그래프를 연다. 오른쪽 열에 좌석 4개가 세로로 놓인다. `beforeOpen`은 그래프를 열기 직전에 페이지에서 돈다. */
async function openHub(page: Page, beforeOpen?: () => void) {
  await prepare(page);
  test.skip(!await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches), "이 브라우저는 터치 화면을 알리지 않는다");
  await page.evaluate(async () => {
    const api = window.__mockDaemon!;
    api.reset();
    const id = await api.seedMission({ agents: 8 });
    const { entities } = await api.client.missionSnapshot({ mission_id: id, snapshot_id: null, cursor: null });
    const tasks = entities.flatMap(entity => entity.kind === "task" ? [entity] : [])
      .sort((a, b) => a.value.ordinal - b.value.ordinal);
    const hub = tasks[2].value.id;
    const linked = tasks.map((entity, i) => ({ ...entity, value: { ...entity.value,
      depends_on: i === 2 ? [tasks[0].value.id, tasks[1].value.id] : i > 2 ? [hub] : [] } }));
    (api.client as unknown as { seedMissionEntities(id: string, entities: unknown[]): void }).seedMissionEntities(id, linked);
    api.openMissionTab(id);
  });
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).click();
  const toggle = page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" });
  if (beforeOpen) { await expect(toggle).toBeVisible(); await page.evaluate(beforeOpen); }
  await toggle.click();
  const graph = page.locator(".office-graph");
  const choose = async (title: string) => {
    await graph.locator("button", { hasText: title }).click();
    await expect(graph.locator('button[aria-pressed="true"]')).toContainText(title);
  };
  await choose("작업 3");
  return { graph, choose };
}

/**
 * 좌석마다 보이는 상자(그래프 기준)와, 상자 위로 몇 px까지 그 좌석이 눌리는지(`reach`)·아래로 몇 px인지(`below`),
 * 상자 안에서 다른 것이 가로채는 높이(`dead`)를 잰다. `x`·`y`는 방금 화면에 들인 상자의 뷰포트 좌표다.
 */
function seats(page: Page) {
  return page.evaluate(() => {
    const graph = document.querySelector(".office-graph")!;
    const scroll = graph.closest<HTMLElement>(".office-graph-scroll")!;
    const list = [...graph.querySelectorAll("button")].map(button => {
      button.scrollIntoView({ block: "center" });
      const box = button.getBoundingClientRect();
      const area = graph.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const hits = (y: number) => document.elementFromPoint(x, y)?.closest("button") === button;
      let reach = 0;
      while (reach < 100 && hits(box.top - reach - 1)) reach++;
      let below = 0;
      while (below < 100 && hits(box.bottom + below + 1)) below++;
      let dead = 0;
      for (let y = box.top + 0.5; y < box.bottom; y++) if (!hits(y)) dead++;
      return { title: button.querySelector("bdi")!.textContent!, column: Math.round((x - area.left) / area.width * 100),
        top: box.top - area.top, bottom: box.bottom - area.top, width: box.width, reach, below, dead, x, y: box.top };
    });
    const area = graph.getBoundingClientRect();
    const port = scroll.getBoundingClientRect();
    return { list, scrolls: scroll.scrollHeight > scroll.clientHeight,
      box: { graphWidth: area.width, graphHeight: area.height, portWidth: port.width, portHeight: port.height,
        // 가로 스크롤 막대가 차지한 높이와, 그래프 아래에 남은 빈 높이
        barRoom: scroll.offsetHeight - scroll.clientHeight, blank: scroll.clientHeight - area.height } };
  });
}

/** 도구를 닫았다 다시 열어 그래프를 새로 놓고, 맨 아랫줄 이름표의 아랫변 바로 안쪽 좌표를 돌려준다. */
async function reopen(page: Page) {
  const graph = page.locator(".office-graph");
  const toggle = page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" });
  const last = graph.locator("button", { hasText: "작업 7" });
  await toggle.click();
  await expect(graph).toHaveCount(0);
  await toggle.click();
  await expect(last).toBeVisible();
  return last.evaluate(button => {
    button.scrollIntoView({ block: "center" });
    const edge = button.getBoundingClientRect();
    return { x: edge.left + edge.width / 2, y: edge.bottom - 3 };
  });
}

for (const width of [1440, 700]) {
  test.describe(`3D 작업 흐름의 좌석을 터치로 고른다, 창 너비 ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("이름표는 그대로 두고 누를 수 있는 영역만 44px로 넓히며, 이웃 좌석과 겹치지 않는다", async ({ page }) => {
      const { graph, choose } = await openHub(page);
      const { list, scrolls } = await seats(page);
      expect(list.map(seat => seat.title)).toHaveLength(7);
      for (const seat of list) {
        // 보이는 이름표는 낮은 그대로다(높이를 키우는 식의 수정이 아니다).
        expect(seat.bottom - seat.top, seat.title).toBeLessThan(TARGET);
        // 이름표 아랫변에서 위로 44px까지 이 좌석이 눌린다. 아래(다음 좌석의 책상 쪽)로는 넓히지 않는다.
        expect(seat.bottom - seat.top + seat.reach, seat.title).toBeGreaterThanOrEqual(TARGET);
        expect(seat.below, seat.title).toBeLessThanOrEqual(1);
        expect(seat.width, seat.title).toBeGreaterThanOrEqual(TARGET);
      }
      // 넓힌 영역이 그래프 밖으로 넘치면 세로 스크롤이 생겨 배치가 달라진다.
      expect(scrolls).toBe(false);

      // 같은 열에서 위아래로 이웃한 좌석 사이에는 어느 좌석도 아닌 띠가 남는다.
      const columns = new Map<number, typeof list>();
      for (const seat of list) columns.set(seat.column, [...columns.get(seat.column) ?? [], seat]);
      let pairs = 0;
      for (const column of columns.values()) {
        column.sort((a, b) => a.top - b.top);
        for (let i = 1; i < column.length; i++) {
          expect(column[i].top - column[i].reach - column[i - 1].bottom, `${column[i - 1].title} → ${column[i].title}`)
            .toBeGreaterThanOrEqual(BAND);
          pairs++;
        }
      }
      expect(pairs).toBe(4); // 왼쪽 열 1쌍, 오른쪽 열 3쌍

      // 실제 탭: 띠의 가운데는 아무 좌석도 고르지 않고, 띠의 양 끝은 각각 가까운 좌석을 고른다.
      const centre = graph.locator('button[aria-pressed="true"]');
      const pair = async () => {
        const now = (await seats(page)).list;
        const upper = now.find(seat => seat.title.includes("작업 4"))!;
        const lower = now.find(seat => seat.title.includes("작업 5"))!;
        // 재는 동안 화면이 다른 좌석으로 넘어갔으므로, 아래 좌석을 다시 화면에 들이고 그 좌표에서 계산한다.
        const { x, y } = await graph.locator("button", { hasText: "작업 5" }).evaluate(button => {
          button.scrollIntoView({ block: "center" });
          const box = button.getBoundingClientRect();
          return { x: box.left + box.width / 2, y: box.top };
        });
        const gap = lower.top - lower.reach - upper.bottom;
        return { x, lowerEdge: y - lower.reach + 2, band: y - lower.reach - gap / 2, upperEdge: y - lower.reach - gap - 2 };
      };
      let at = await pair();
      await page.touchscreen.tap(at.x, at.band);
      await expect(centre).toContainText("작업 3");
      await page.touchscreen.tap(at.x, at.lowerEdge);
      await expect(centre).toContainText("작업 5");
      await choose("작업 3");
      at = await pair();
      await page.touchscreen.tap(at.x, at.upperEdge);
      await expect(centre).toContainText("작업 4");
    });

    // 그래프가 가로로 스크롤될 만큼 좁으면 맨 아랫줄 이름표가 스크롤 영역의 아랫변에 닿는다. 자리를 차지하지 않는 가로 스크롤
    // 막대(macOS 기본)는 그 위에 겹치며, 그래프를 연 뒤 0.2–0.9초 동안 보이는 사이 이름표 아래쪽 절반(31px 중 15px)의
    // 클릭을 가져갔다.
    test("그래프를 연 직후에도 맨 아랫줄 좌석의 이름표는 가로 스크롤 막대에 가리지 않는다", async ({ page }) => {
      const { graph } = await openHub(page);
      const { list, box } = await seats(page);
      // 좌석 배치는 그대로다: 그래프는 960:500이고, 가로로 스크롤되지 않는 너비에서는 그래프 아래에 아무것도 더하지 않는다.
      expect(box.graphHeight / box.graphWidth).toBeCloseTo(500 / 960, 2);
      const sideways = box.graphWidth > box.portWidth;
      expect(sideways).toBe(width === 700);
      if (!sideways) expect(box.portHeight - box.graphHeight).toBeLessThanOrEqual(1);
      for (const seat of list) expect(seat.dead, seat.title).toBe(0);
      expect(list.reduce((low, seat) => seat.bottom > low.bottom ? seat : low).title).toContain("작업 7");

      // 다시 열면 막대가 잠깐 보인다. 그 1.2초 동안 이름표 안에서 다른 것이 가로챈 높이의 최댓값.
      await reopen(page);
      const covered = await graph.locator("button", { hasText: "작업 7" }).evaluate(async button => {
        const box = button.getBoundingClientRect();
        const x = box.left + box.width / 2;
        let most = 0;
        for (const started = performance.now(); performance.now() - started < 1200;) {
          let dead = 0;
          for (let y = box.top + 0.5; y < box.bottom; y++) if (document.elementFromPoint(x, y)?.closest("button") !== button) dead++;
          most = Math.max(most, dead);
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        return most;
      });
      expect(covered).toBe(0);
      // 막대가 보이는 동안 아랫변 바로 안쪽을 마우스로 눌러도 그 좌석이 골라진다.
      const point = await reopen(page);
      await page.waitForTimeout(450);
      await page.mouse.click(point.x, point.y);
      await expect(graph.locator('button[aria-pressed="true"]')).toContainText("작업 7");
    });
  });
}

// 스크롤 막대가 제 자리를 차지하는 화면(Windows·Linux, macOS의 "항상 표시")에서는 막대가 이름표를 덮지 않는다. 그런 화면에서
// 막대가 놓일 띠까지 두면 그래프 아래에 빈 20px가 더 생겼다. 이 조건은 두 엔진 모두 스크롤 영역의 막대 스타일로 만든다.
const OWN_ROOM = ".office-graph-scroll::-webkit-scrollbar { height: 15px; } .office-graph-scroll::-webkit-scrollbar-thumb { background: #888; }";

test.describe("스크롤 막대가 제 자리를 차지하는 화면, 창 너비 700", () => {
  test.use({ viewport: { width: 700, height: 900 } });

  test("막대가 놓일 띠를 더하지 않고, 좌석 위치와 누르는 영역은 막대가 겹치는 화면과 같다", async ({ page }) => {
    const { graph } = await openHub(page);
    // 먼저 이 브라우저의 기본 막대로 잰다. 띠는 막대가 자리를 차지하지 않을 때만 있다.
    const plain = await seats(page);
    expect(plain.box.blank).toBeCloseTo(plain.box.barRoom ? 0 : 20, 0);

    // 같은 페이지에서 막대에 자리를 주고 그래프를 다시 놓는다.
    await page.addStyleTag({ content: OWN_ROOM });
    const point = await reopen(page);
    await expect(graph.locator('button[aria-pressed="true"]')).toContainText("작업 3");
    const own = await seats(page);
    expect(own.box.barRoom).toBeGreaterThan(0);
    expect(own.box.graphWidth).toBeGreaterThan(own.box.portWidth);
    // 그래프 바로 아래가 막대다: 빈 띠도, 세로 스크롤도 없다.
    expect(own.box.blank).toBeLessThanOrEqual(1);
    expect(own.scrolls).toBe(false);

    expect(own.list).toHaveLength(7);
    own.list.forEach((seat, i) => {
      const before = plain.list[i];
      expect(seat.title).toBe(before.title);
      for (const side of ["top", "bottom", "width", "column"] as const) expect(seat[side], `${seat.title} ${side}`).toBeCloseTo(before[side], 1);
      expect(seat.reach, seat.title).toBe(before.reach);
      expect(seat.bottom - seat.top + seat.reach, seat.title).toBeGreaterThanOrEqual(TARGET);
      expect(seat.below, seat.title).toBeLessThanOrEqual(1);
      expect(seat.dead, seat.title).toBe(0);
    });
    // 맨 아랫줄 이름표의 아랫변 바로 안쪽도 그 좌석을 고른다.
    await page.mouse.click(point.x, point.y);
    await expect(graph.locator('button[aria-pressed="true"]')).toContainText("작업 7");

    // 막대가 아직 없는 넓은 창에서 연 그래프를 좁혀도 띠를 더하지 않는다.
    await page.setViewportSize({ width: 1440, height: 900 });
    await reopen(page);
    await page.setViewportSize({ width: 700, height: 900 });
    await expect.poll(async () => (await seats(page)).box.barRoom).toBeGreaterThan(0);
    expect((await seats(page)).box.blank).toBeLessThanOrEqual(1);
  });
});

// 키보드 사례지만 같은 두 쪽짜리 그래프(openHub)를 쓰므로 여기에 둔다. 터치 화면에도 키보드는 붙는다.
test("끝 페이지로 넘긴 페이지 버튼에 초점이 남고 Escape로 그래프를 닫는다", async ({ page }) => {
  const { graph } = await openHub(page);
  const panel = page.locator(".office-tools-panel").filter({ has: graph });
  const toggle = page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" });
  const count = panel.locator(".office-controls output");
  const previous = panel.getByRole("button", { name: "이전 페이지", exact: true });
  const next = panel.getByRole("button", { name: "다음 페이지", exact: true });
  const atEnd = async (button: Locator, shown: string) => {
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(count).toHaveText(shown);
    // 끝 페이지의 버튼은 누름만 무시한다. `disabled`가 되면 WebKit에서 초점이 문서로 빠지고 Escape가 그래프에 닿지 않는다.
    await expect(button).toHaveJSProperty("disabled", false);
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Enter");
    await expect(count).toHaveText(shown);
    await expect(button).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(graph).toBeHidden();
    await expect(toggle).toBeFocused();
  };
  await expect(count).toHaveText("1/2");
  await atEnd(next, "2/2");
  // 다시 열면 첫 페이지다. 둘째 페이지로 갔다가 ←로 첫 페이지에 닿는다.
  await page.keyboard.press("Enter");
  await expect(count).toHaveText("1/2");
  await next.click();
  await atEnd(previous, "1/2");
});

// 화면 낭독기 사례지만 같은 그래프(openHub)를 쓰고, 이름표 크기를 재는 위 사례들이 보이는 배치를 함께 지킨다.
test("좌석 이름은 선택한 좌석의 선행·후속 관계로 시작하고, 그 말은 화면에 자리를 차지하지 않는다", async ({ page }) => {
  const { graph, choose } = await openHub(page);
  const seat = (title: string) => graph.locator("button", { hasText: title });
  // 작업 3은 작업 1·2 다음이고 작업 4부터의 앞이다. 화면에서는 열의 위치와 선으로만 구분된다.
  await expect(seat("작업 1")).toHaveAccessibleName(/^선행 작업 · #1 · 작업 1/);
  await expect(seat("작업 2")).toHaveAccessibleName(/^선행 작업 · #2 · 작업 2/);
  await expect(seat("작업 4")).toHaveAccessibleName(/^후속 작업 · #4 · 작업 4/);
  await expect(seat("작업 3")).toHaveAccessibleName(/^#3 · 작업 3/);
  await expect(seat("작업 3")).toHaveAttribute("aria-pressed", "true");
  const spoken = seat("작업 4").locator(".mission-visually-hidden");
  await expect(spoken).toHaveCSS("clip-path", "inset(50%)");
  expect(await spoken.evaluate((el: HTMLElement) => [el.offsetWidth, el.offsetHeight])).toEqual([1, 1]);

  // 작업 4를 고르면 작업 3이 그 선행이 된다.
  await choose("작업 4");
  await expect(seat("작업 3")).toHaveAccessibleName(/^선행 작업 · #3 · 작업 3/);
  await expect(seat("작업 4")).toHaveAccessibleName(/^#4 · 작업 4/);
});

// WebGL이 없으면 3D 그림 대신 좌석마다 원 하나를 그린다(OfficeGraph.tsx의 Stations). 이름표·선·머리글과 키보드 조작은 그림과
// 따로라 그대로여야 한다. 형식은 있어도 컨텍스트를 주지 않는 쪽이 흔하다(하드웨어 가속을 끈 브라우저).
const withoutWebgl: [string, () => void][] = [
  ["WebGL2 형식이 없으면", () => { Reflect.deleteProperty(window, "WebGL2RenderingContext"); }],
  ["WebGL 컨텍스트를 받지 못하면", () => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      return /webgl/.test(String(args[0])) ? null : (getContext as (...all: unknown[]) => unknown).apply(this, args);
    } as typeof getContext;
  }],
];
for (const [name, removeWebgl] of withoutWebgl) {
  test(`${name} 좌석을 원으로 그리고, 관계 표시와 키보드 조작은 그대로다`, async ({ page }) => {
    const { graph } = await openHub(page, removeWebgl);
    const panel = page.locator(".office-tools-panel").filter({ has: graph });
    const seat = (title: string) => graph.locator("button", { hasText: title });
    const chosen = graph.locator('button[aria-pressed="true"]');
    // 대체 그림: 캔버스 없이 좌석마다 원 하나, 선택한 좌석만 큰 원이고 그 원은 제 이름표 바로 위에 있다.
    const plain = async (seats: number) => {
      await expect(graph.locator("button")).toHaveCount(seats);
      await expect(graph.locator("circle")).toHaveCount(seats);
      await expect(graph.locator("svg > path")).toHaveCount(seats - 1);
      await expect(graph.locator("canvas")).toHaveCount(0);
      const [circle, label] = [await graph.locator('circle[r="21"]').boundingBox(), await chosen.boundingBox()];
      expect(Math.abs(circle!.x + circle!.width / 2 - (label!.x + label!.width / 2))).toBeLessThan(2);
      expect(circle!.y + circle!.height / 2).toBeLessThan(label!.y);
    };
    await plain(7);
    await expect(graph.locator(".office-graph-head span")).toHaveText(["선행 작업 · 2", "선택한 좌석", "후속 작업 · 5"]);
    await expect(seat("작업 1")).toHaveAccessibleName(/^선행 작업 · #1 · 작업 1/);
    await expect(seat("작업 4")).toHaveAccessibleName(/^후속 작업 · #4 · 작업 4/);

    // 키보드만으로: 고른 좌석에서 Tab은 첫 후속 좌석이다. Space로 고르면 그 좌석이 가운데로 오고 초점이 따라간다.
    await expect(chosen).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(seat("작업 4")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(chosen).toContainText("작업 4");
    await expect(chosen).toBeFocused();
    await plain(2);
    // Shift+Tab은 그 선행인 작업 3이고, Enter로 되돌아간다.
    await page.keyboard.press("Shift+Tab");
    await expect(seat("작업 3")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(chosen).toContainText("작업 3");
    await expect(chosen).toBeFocused();
    await plain(7);
    // 선행 좌석 둘을 거슬러 가면 다음 페이지 버튼이다. 넘긴 쪽도 원으로 그리고, Escape로 닫아 Enter로 다시 열어도 같다.
    for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+Tab");
    await expect(panel.getByRole("button", { name: "다음 페이지", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel.locator(".office-controls output")).toHaveText("2/2");
    await plain(2);
    await page.keyboard.press("Escape");
    await expect(graph).toBeHidden();
    await expect(page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" })).toBeFocused();
    await page.keyboard.press("Enter");
    await plain(7);
  });
}

/** 3D 그림이 그려진 픽셀 수. 캔버스가 없으면(대체 그림) 생길 때까지 기다린다. */
const painted = (graph: Locator) => graph.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
  if (!canvas.width) return 0;
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
  let count = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) count++;
  return count;
});

// 장면 모듈(officeGraphScene)을 받지 못해도 같은 대체 그림으로 연다. Chromium은 받지 못한 모듈 주소를 페이지가 살아 있는 동안
// 다시 받지 않아, 받을 수 있게 된 뒤에도 새로 고쳐야 3D 그림이 돌아왔다(officeGraphLoad.ts).
test("장면 모듈을 받지 못하면 원으로 그리고, 받을 수 있게 된 뒤 다시 열면 새로 고치지 않아도 3D 그림이 돌아온다", async ({ page }) => {
  const scene = /officeGraphScene/;
  await page.route(scene, route => route.abort());
  const { graph } = await openHub(page);
  test.skip(!await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2")), "WebGL2가 없으면 늘 대체 그림이다");
  const toggle = page.locator(".office-tool-toggle", { hasText: "3D 작업 흐름" });
  const reopen = async () => {
    await toggle.click();
    await expect(graph).toBeHidden();
    await toggle.click();
    await expect(graph.locator("button")).toHaveCount(7);
  };
  const plain = async () => {
    await expect(graph.locator("circle")).toHaveCount(7);
    await expect(graph.locator("canvas")).toHaveCount(0);
  };
  await plain();
  // 아직 받지 못하는 동안 다시 열어도 대체 그림이다. 이 시도의 주소도 거절로 남으므로 다음 시도는 또 다른 주소여야 한다.
  await reopen();
  await plain();
  await page.unroute(scene);
  await reopen();
  await expect.poll(() => painted(graph)).toBeGreaterThan(0);
  await expect(graph.locator("circle")).toHaveCount(0);
});

// 잠깐의 실패라면 닫았다 열 필요도 없다. 그래프를 연 채 두면 2초·4초·8초·16초·30초 뒤에 다시 받아 본다(officeGraphLoad.ts의 retryScene).
test("장면 모듈을 잠깐 받지 못해도 그래프를 연 채 두면 닫았다 열지 않고 3D 그림이 돌아오고, 초점은 제자리다", async ({ page }) => {
  const scene = /officeGraphScene/;
  await page.route(scene, route => route.abort());
  const { graph } = await openHub(page);
  test.skip(!await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2")), "WebGL2가 없으면 늘 대체 그림이다");
  const chosen = graph.locator('button[aria-pressed="true"]');
  // 막혀 있는 동안은 다시 받아도 실패하므로 얼마나 걸리든 대체 그림이다.
  await expect(graph.locator("circle")).toHaveCount(7);
  await expect(graph.locator("canvas")).toHaveCount(0);
  await expect(chosen).toBeFocused();
  await page.unroute(scene);
  // 다음 시도까지의 간격은 여기까지 걸린 시간에 달렸다: 보통 첫 시도인 2초 안, 14초가 지난 뒤라면 16초다.
  await expect.poll(() => painted(graph), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(graph.locator("circle")).toHaveCount(0);
  // 그림만 바뀌었다: 좌석 이름표는 그대로라 키보드 초점이 남는다.
  await expect(chosen).toBeFocused();
  await expect(chosen).toContainText("작업 3");
});

// 다섯 번을 다 쓰고 나면 스스로는 더 받아 보지 않는다. 네트워크가 돌아왔다는 신호(online)나 화면이 다시 보인다는
// 신호에 처음부터 다시 받아 보므로, 오래 끊겼다 돌아와도 그래프를 닫았다 열 필요가 없다.
test("다시 받기 다섯 번이 모두 실패한 뒤에도 네트워크가 돌아왔다는 신호에 닫았다 열지 않고 3D 그림이 돌아온다", async ({ page }) => {
  await page.clock.install();
  const scene = /officeGraphScene/;
  let asked = 0;
  await page.route(scene, route => { asked++; return route.abort(); });
  const { graph } = await openHub(page);
  test.skip(!await page.evaluate(() => !!document.createElement("canvas").getContext("webgl2")), "WebGL2가 없으면 늘 대체 그림이다");
  const chosen = graph.locator('button[aria-pressed="true"]');
  // 2·4·8·16·30초 간격의 다섯 번을 시계를 돌려 흘려보낸다. 다음 대기는 앞선 실패가 확인된 뒤에 시작하므로 1초씩 돌린다.
  for (let second = 0; asked < 6 && second < 120; second++) await page.clock.fastForward(1000);
  await expect.poll(() => asked).toBe(6);
  // 그 뒤로는 받을 수 있게 되어도, 시간이 더 흘러도 스스로 받아 보지 않는다.
  await page.unroute(scene);
  for (let second = 0; second < 120; second++) await page.clock.fastForward(1000);
  expect(asked).toBe(6);
  await expect(graph.locator("circle")).toHaveCount(7);
  await expect(graph.locator("canvas")).toHaveCount(0);
  // 신호가 오면 다시 시작한다: 첫 시도는 2초 뒤다.
  await page.evaluate(() => { window.dispatchEvent(new Event("online")); });
  await page.clock.fastForward(2000);
  await expect.poll(() => painted(graph), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(graph.locator("circle")).toHaveCount(0);
  await expect(chosen).toBeFocused();
  await expect(chosen).toContainText("작업 3");
});
