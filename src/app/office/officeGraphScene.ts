import {
  BoxGeometry, CylinderGeometry, DirectionalLight, HemisphereLight, Mesh, MeshStandardMaterial,
  OrthographicCamera, Scene, WebGLRenderer,
} from "three";

export type Station = { x: number; y: number; color: string; selected: boolean; impact: number };

// One WebGL context for the page, kept between openings of the graph. A context cannot be freed on
// demand, so one per opening piled up against the page's limit (about 16) that the terminal renderers
// share; past it the browser drops a context that may belong to a live terminal (see ContextPool.ts).
let gpu: ReturnType<typeof createGpu> | undefined;

function createGpu() {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
  const camera = new OrthographicCamera(-480, 480, 250, -250, 1, 2400);
  camera.position.set(0, 960, 720);
  camera.lookAt(0, 0, 0);
  return { renderer, camera, box: new BoxGeometry(), cylinder: new CylinderGeometry(.5, .5, 1, 24),
    materials: new Map<string, MeshStandardMaterial>() };
}

// One buffer pixel per device pixel keeps the desks sharp. Past 2 the multisampled buffers grow with
// the square of the ratio for detail nobody sees.
const ratio = () => Math.min(globalThis.devicePixelRatio || 1, 2);

// The canvas and accessible HTML labels share a 960 × 500 orthographic projection.
// Only render on changes. All desks share two geometries and a small material palette.
export function createGraphScene(canvas: HTMLCanvasElement, fallback: () => void, away?: (lost: boolean) => void) {
  if (gpu?.renderer.getContext().isContextLost()) gpu = undefined;
  const { renderer, camera, box, cylinder, materials } = gpu ??= createGpu();
  // The shared context draws off screen; each frame is copied to the canvas on the page.
  const frame = renderer.domElement;
  const page = canvas.getContext("2d")!;
  function material(color: string) {
    let m = materials.get(color);
    if (!m) {
      m = new MeshStandardMaterial({ color, roughness: .68, metalness: .16 });
      materials.set(color, m);
    }
    return m;
  }
  // A lost context may come back. Until then the page shows its plain picture (`away`); when the browser returns
  // the context the desks are drawn again without reopening the graph. Three's own listener, added when the
  // renderer was made, has set the context up again by the time `back` runs.
  const lost = () => away ? away(true) : fallback();
  const back = () => {
    try {
      if (shown) graph.draw(shown);
      away?.(false);
    } catch { fallback(); }
  };
  frame.addEventListener("webglcontextlost", lost);
  frame.addEventListener("webglcontextrestored", back);
  // A window moved to a display of another density is redrawn at once, without waiting for a data change,
  // and only when the buffers would change size. A resolution query names one ratio: each change needs a new one.
  let shown: Station[] | undefined;
  let density: MediaQueryList | undefined;
  function watchDensity() {
    density = globalThis.matchMedia?.(`(resolution: ${globalThis.devicePixelRatio}dppx)`);
    density?.addEventListener("change", rescale, { once: true });
  }
  function rescale() {
    watchDensity();
    if (!shown || canvas.width === Math.round(960 * ratio())) return;
    try { graph.draw(shown); } catch { fallback(); }
  }
  const graph = {
    draw(stations: Station[]) {
      shown = stations;
      // Sizing a canvas reallocates and clears it, so both are sized only when the size changes
      // (first draw, after the idle 1×1, another ratio).
      const width = Math.round(960 * ratio());
      const height = Math.round(500 * ratio());
      if (frame.width !== width) renderer.setSize(width, height, false);
      if (canvas.width !== width) {
        canvas.width = width;
        canvas.height = height;
      }
      const scene = new Scene();
      const light = new DirectionalLight(0xfff6e7, 2.6);
      light.position.set(-3, 7, 4);
      scene.add(light, new HemisphereLight(0xdcedff, 0x556faa, 1.95));
      for (const station of stations) {
        const { color, selected, impact } = station;
        const scale = selected ? 1.35 : 1;
        const pedestal = 4 + Math.min(impact, 5) * 2;
        const part = (x: number, y: number, z: number, w: number, h: number, d: number,
          paint: string, round = false, turn = 0) => {
          const mesh = new Mesh(round ? cylinder : box, material(paint));
          mesh.scale.set(w * scale, h * scale, d * scale);
          mesh.rotation.y = turn;
          mesh.position.set(station.x - 480 + x * scale, y * scale, (station.y - 250) / .8 + z * scale);
          scene.add(mesh);
        };
        part(0, 0, 0, 96, 4, 58, "#182744", true);
        part(0, pedestal / 2, 0, 88, pedestal, 50, color, true);
        part(0, pedestal, 0, 82, 3, 46, "#344967", true);
        for (const x of [-23, 23]) part(x, pedestal + 9, 3, 4, 16, 14, "#84a7ca");
        part(0, pedestal + 17, 4, 58, 4, 19, "#d5e5fa", false, -.09);
        part(-12, pedestal + 28, 3, 25, 18, 4, "#192941", false, -.18);
        part(-12, pedestal + 28, 5, 22, 14, 1, color, false, -.18);
        part(14, pedestal + 23, -5, 14, 18, 14, "#a1bad4", true);
        part(14, pedestal + 37, -4, 22, 17, 17, "#e8f6ff", false, .15);
        part(15, pedestal + 37, 4, 18, 11, 3, "#12223e", false, .15);
        for (const x of [11, 19]) part(x, pedestal + 37, 6, 3, 5, 2, color);
      }
      renderer.render(scene, camera);
      scene.clear();
      page.clearRect(0, 0, width, height);
      page.drawImage(frame, 0, 0);
    },
    dispose() {
      density?.removeEventListener("change", rescale);
      frame.removeEventListener("webglcontextlost", lost);
      frame.removeEventListener("webglcontextrestored", back);
      canvas.width = canvas.height = 0; // a dropped 2D canvas keeps its pixels until garbage collection
      if (!renderer.getContext().isContextLost()) {
        renderer.setSize(1, 1, false); // idle: the context stays, its buffers go
        return;
      }
      if (gpu?.renderer === renderer) gpu = undefined; // released below: not reused if the browser restores it
      box.dispose();
      cylinder.dispose();
      materials.forEach(m => m.dispose());
      renderer.dispose();
    },
  };
  watchDensity();
  return graph;
}
