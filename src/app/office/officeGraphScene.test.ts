import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Object3D } from "three";

// The scene's geometry, materials and camera are the real Three.js ones; only the WebGL renderer is replaced.
const renderers: FakeRenderer[] = [];
class FakeRenderer {
  lost = false;
  frames = 0;
  disposed = false;
  /** Every allocation of the drawing buffer. */
  sizes: string[] = [];
  domElement = Object.assign(new EventTarget(), { width: 300, height: 150 });
  constructor() { renderers.push(this); }
  getContext() { return { isContextLost: () => this.lost }; }
  setSize(width: number, height: number) {
    this.sizes.push(`${width}x${height}`);
    Object.assign(this.domElement, { width, height });
  }
  /** Every geometry drawn. Three keeps a geometry's GPU buffers until the geometry is disposed. */
  geometries = new Set<unknown>();
  render(scene: Object3D) {
    this.frames++;
    scene.traverse(part => { if ("geometry" in part) this.geometries.add(part.geometry); });
  }
  dispose() { this.disposed = true; }
}
vi.mock("three", async original => ({ ...await original<typeof import("three")>(), WebGLRenderer: FakeRenderer }));

const stations = [{ x: 480, y: 250, color: "#60efd4", selected: true, impact: 2 }];

function pageCanvas() {
  const copies: unknown[] = [];
  // Assigning a canvas width reallocates and clears it, also when the value is the same.
  const sizes: number[] = [];
  let width = 300;
  const canvas = {
    height: 150,
    get width() { return width; },
    set width(value: number) { sizes.push(value); width = value; },
    getContext: () => ({ clearRect() {}, drawImage: (frame: unknown) => copies.push(frame) }),
  };
  return { canvas, copies, sizes, element: canvas as unknown as HTMLCanvasElement };
}

// A page on a display of the given density. A `(resolution: Ndppx)` query reports a change when the
// window moves to a display where its answer differs, as browsers do.
function displayOf(dpr: number) {
  type Listener = { run: () => void; once: boolean };
  const queries: { media: string; listeners: Listener[] }[] = [];
  const matches = (media: string, ratio: number) => media === `(resolution: ${ratio}dppx)`;
  vi.stubGlobal("devicePixelRatio", dpr);
  vi.stubGlobal("matchMedia", (media: string) => {
    const query = {
      media,
      listeners: [] as Listener[],
      addEventListener(_: string, run: () => void, options?: { once?: boolean }) {
        query.listeners.push({ run, once: !!options?.once });
      },
      removeEventListener(_: string, run: () => void) {
        query.listeners = query.listeners.filter(listener => listener.run !== run);
      },
    };
    queries.push(query);
    return query;
  });
  return {
    listening: () => queries.filter(query => query.listeners.length).map(query => query.media),
    moveTo(next: number) {
      const previous = dpr;
      dpr = next;
      vi.stubGlobal("devicePixelRatio", next);
      for (const query of [...queries]) {
        if (matches(query.media, previous) === matches(query.media, next)) continue;
        const fired = query.listeners;
        query.listeners = fired.filter(listener => !listener.once);
        fired.forEach(listener => listener.run());
      }
    },
  };
}

// Each test starts with a page that has not opened the graph yet.
async function freshScene() {
  vi.resetModules();
  return (await import("./officeGraphScene")).createGraphScene;
}

beforeEach(() => { renderers.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); });

it.each([1, 2])("화면 배율 %d: 기기 픽셀에 맞춰 그리고, 다시 열어도 WebGL 컨텍스트를 새로 만들지 않으며, 닫혀 있는 동안에는 버퍼를 돌려준다", async dpr => {
  vi.stubGlobal("devicePixelRatio", dpr);
  const sharp = { width: 960 * dpr, height: 500 * dpr };
  const createGraphScene = await freshScene();
  const first = pageCanvas();
  const opened = createGraphScene(first.element, () => {});
  opened.draw(stations);
  const [renderer] = renderers;
  expect(renderer.domElement).toMatchObject(sharp);
  expect(first.canvas).toMatchObject(sharp);
  expect(first.copies).toEqual([renderer.domElement]);

  opened.dispose();
  expect(renderer.domElement).toMatchObject({ width: 1, height: 1 });
  expect(first.canvas).toMatchObject({ width: 0, height: 0 });
  expect(renderer.disposed).toBe(false);

  const second = pageCanvas();
  const reopened = createGraphScene(second.element, () => {});
  reopened.draw(stations);
  expect(renderers).toHaveLength(1);
  expect(renderer.domElement).toMatchObject(sharp);
  expect(second.canvas).toMatchObject(sharp);
  expect(renderer.frames).toBe(2);
  expect(second.copies).toEqual([renderer.domElement]);
});

it.each([[3, 1920, 1000], [1.5, 1440, 750]])("화면 배율 %d에서는 %d×%d 버퍼에 그린다: 2배까지만 따라간다", async (dpr, width, height) => {
  vi.stubGlobal("devicePixelRatio", dpr);
  const createGraphScene = await freshScene();
  const page = pageCanvas();
  createGraphScene(page.element, () => {}).draw(stations);
  expect(renderers[0].domElement).toMatchObject({ width, height });
  expect(page.canvas).toMatchObject({ width, height });
});

it("같은 배율로 다시 그릴 때는 버퍼를 다시 잡지 않고, 배율이 바뀌면 한 번만 다시 잡는다", async () => {
  vi.stubGlobal("devicePixelRatio", 2);
  const createGraphScene = await freshScene();
  const page = pageCanvas();
  const scene = createGraphScene(page.element, () => {});
  for (let i = 0; i < 3; i++) scene.draw(stations);
  expect(renderers[0].sizes).toEqual(["1920x1000"]);
  expect(page.sizes).toEqual([1920]);

  vi.stubGlobal("devicePixelRatio", 1); // the window moved to a standard-density display
  for (let i = 0; i < 2; i++) scene.draw(stations);
  expect(renderers[0].sizes).toEqual(["1920x1000", "960x500"]);
  expect(page.sizes).toEqual([1920, 960]);
  expect(renderers[0].frames).toBe(5);
  expect(page.copies).toHaveLength(5);
});

it("그래프가 열린 동안 화면 배율이 1↔2로 바뀌면 선택·데이터 변경 없이도 그 해상도로 다시 그린다", async () => {
  const display = displayOf(1);
  const createGraphScene = await freshScene();
  const page = pageCanvas();
  const scene = createGraphScene(page.element, () => {});
  scene.draw(stations); // the component draws once, and again only when its data changes

  display.moveTo(2);
  expect(renderers[0].domElement).toMatchObject({ width: 1920, height: 1000 });
  expect(page.canvas).toMatchObject({ width: 1920, height: 1000 });
  expect(page.copies).toHaveLength(2);

  display.moveTo(1);
  expect(renderers[0].domElement).toMatchObject({ width: 960, height: 500 });
  expect(page.canvas).toMatchObject({ width: 960, height: 500 });
  // One allocation and one frame per change of ratio, nothing in between.
  expect(renderers[0].sizes).toEqual(["960x500", "1920x1000", "960x500"]);
  expect(page.sizes).toEqual([960, 1920, 960]);
  expect(renderers[0].frames).toBe(3);
  expect(display.listening()).toEqual(["(resolution: 1dppx)"]);
});

it("버퍼 크기가 그대로인 배율 변경과 닫은 뒤의 변경에는 다시 그리지 않는다", async () => {
  const display = displayOf(2);
  const createGraphScene = await freshScene();
  const page = pageCanvas();
  const scene = createGraphScene(page.element, () => {});
  display.moveTo(3); // nothing drawn yet: nothing to redraw
  expect(renderers[0].frames).toBe(0);

  scene.draw(stations);
  display.moveTo(2); // 3 and 2 both draw at the cap
  expect(renderers[0].frames).toBe(1);
  expect(renderers[0].sizes).toEqual(["1920x1000"]);
  expect(page.sizes).toEqual([1920]);

  display.moveTo(1); // still followed after the changes that needed nothing
  expect(page.canvas).toMatchObject({ width: 960, height: 500 });
  expect(renderers[0].frames).toBe(2);

  scene.dispose();
  expect(display.listening()).toEqual([]);
  display.moveTo(2);
  expect(renderers[0].frames).toBe(2);
  expect(renderers[0].domElement).toMatchObject({ width: 1, height: 1 });
});

it("열고 닫기를 되풀이해도 렌더러·도형·리스너가 쌓이지 않는다", async () => {
  const display = displayOf(1);
  const createGraphScene = await freshScene();
  const closed = vi.fn();
  for (let i = 0; i < 20; i++) {
    const scene = createGraphScene(pageCanvas().element, closed);
    scene.draw(stations);
    scene.dispose();
  }
  expect(renderers).toHaveLength(1);
  expect(renderers[0].geometries.size).toBe(2); // one box and one cylinder for every desk of every opening
  expect(display.listening()).toEqual([]);

  // A listener left on the shared canvas keeps its closed graph in memory and is told about a loss it cannot show.
  const open = vi.fn();
  createGraphScene(pageCanvas().element, open);
  renderers[0].domElement.dispatchEvent(new Event("webglcontextlost"));
  expect(open).toHaveBeenCalledTimes(1);
  expect(closed).not.toHaveBeenCalled();
});

// The graph has no motion of its own, which is why it needs no prefers-reduced-motion rule:
// a frame is drawn when the page asks for one (a chosen seat, new data) and never in between.
it("가만히 두면 스스로 다시 그리지 않고, 요청한 그리기는 그 한 번만 그린다", async () => {
  displayOf(1);
  const createGraphScene = await freshScene();
  vi.useFakeTimers();
  const frameRequests = vi.fn();
  vi.stubGlobal("requestAnimationFrame", frameRequests);
  try {
    const page = pageCanvas();
    const scene = createGraphScene(page.element, () => {});
    scene.draw(stations);
    await vi.advanceTimersByTimeAsync(5000);
    expect(renderers[0].frames).toBe(1);
    expect(page.copies).toHaveLength(1);

    scene.draw([{ ...stations[0], selected: false }]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(renderers[0].frames).toBe(2);
    expect(frameRequests).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    scene.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("배율이 바뀌어 다시 그리다 실패하면 대체 그림으로 넘긴다", async () => {
  const display = displayOf(1);
  const createGraphScene = await freshScene();
  const fallback = vi.fn();
  createGraphScene(pageCanvas().element, fallback).draw(stations);
  renderers[0].render = () => { throw new Error("WebGL failed"); };
  display.moveTo(2);
  expect(fallback).toHaveBeenCalledTimes(1);
});

it("컨텍스트를 잃으면 대체 그림으로 넘기고, 다음에 열 때 새 컨텍스트로 다시 그린다", async () => {
  const createGraphScene = await freshScene();
  const fallback = vi.fn();
  const opened = createGraphScene(pageCanvas().element, fallback);
  renderers[0].lost = true;
  renderers[0].domElement.dispatchEvent(new Event("webglcontextlost"));
  expect(fallback).toHaveBeenCalledTimes(1);
  opened.dispose();
  expect(renderers[0].disposed).toBe(true);

  // The browser may restore a context whose renderer was already released: it must not be reused.
  renderers[0].lost = false;
  const reopened = createGraphScene(pageCanvas().element, fallback);
  expect(renderers).toHaveLength(2);

  // Lost while the graph was closed: nobody was listening, so the next opening checks.
  reopened.dispose();
  renderers[1].lost = true;
  createGraphScene(pageCanvas().element, fallback).draw(stations);
  expect(renderers).toHaveLength(3);
  expect(renderers[2].frames).toBe(1);
  expect(fallback).toHaveBeenCalledTimes(1);
});

it("열린 채 컨텍스트를 잃었다가 돌려받으면 닫았다 열지 않고 같은 컨텍스트로 최신 데이터를 다시 그린다", async () => {
  const createGraphScene = await freshScene();
  const fallback = vi.fn();
  const away = vi.fn();
  const page = pageCanvas();
  const opened = createGraphScene(page.element, fallback, away);
  opened.draw(stations);
  const [renderer] = renderers;
  const frame = renderer.domElement;
  renderer.lost = true;
  frame.dispatchEvent(new Event("webglcontextlost"));
  // 잃은 동안은 화면이 대체 그림을 보여 준다. 영구 대체(fallback)가 아니라 돌아올 수 있는 상태다.
  expect(away.mock.calls).toEqual([[true]]);
  opened.draw([{ ...stations[0], x: 142 }]); // 그 사이 바뀐 데이터

  const drawn: number[] = [];
  renderer.render = scene => { drawn.push(scene.children.find(part => "geometry" in part)!.position.x); };
  renderer.lost = false;
  frame.dispatchEvent(new Event("webglcontextrestored"));
  expect(drawn).toEqual([142 - 480]);
  expect(page.copies.at(-1)).toBe(frame);
  expect(away.mock.calls).toEqual([[true], [false]]);
  expect(renderers).toHaveLength(1);
  expect(fallback).not.toHaveBeenCalled();

  // 돌려받고 다시 그리다 실패하면 대체 그림에 남는다.
  renderer.render = () => { throw new Error("WebGL failed"); };
  frame.dispatchEvent(new Event("webglcontextrestored"));
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(away).toHaveBeenCalledTimes(2);

  // 닫은 그래프는 복원 신호를 더 듣지 않는다.
  opened.dispose();
  frame.dispatchEvent(new Event("webglcontextrestored"));
  expect(fallback).toHaveBeenCalledTimes(1);
});
