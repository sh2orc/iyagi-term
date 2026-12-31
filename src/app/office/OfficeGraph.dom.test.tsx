import { act, useState } from "react";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { click, renderUi, resetAllMissionState } from "../../features/missions/testSupport";
import { t } from "../../i18n";
import { OfficeTools } from "./OfficeTools";
import { OfficeGraph } from "./OfficeGraph";
import { retryScene, sceneLoader } from "./officeGraphLoad";
import type { Seat } from "./Desk";

beforeEach(resetAllMissionState);

// first → hub → a, b: the hub waits for "first", and "a" and "b" wait for the hub.
const seat = (id: string, parents: string[]): Seat => ({ id, title: id, parents, tone: "waiting", status: "", subtitle: "" });
const seats = [seat("first", []), seat("hub", ["first"]), seat("a", ["hub"]), seat("b", ["hub"])];

/** The graph with the office's selection, and two controls outside it that change the selection (the floor's desks). */
function Office({ list }: { list: Seat[] }) {
  const [current, select] = useState("hub");
  return <OfficeTools>
    <OfficeGraph seats={list} current={current} impact={new Map()} select={select} />
    {["first", "hub"].map(id => <button key={id} type="button" data-outside={id} onClick={() => select(id)}>{id}</button>)}
  </OfficeTools>;
}

function open(list = seats) {
  const ui = renderUi(<Office list={list} />);
  click(ui.container.querySelector(".office-tool-toggle"));
  const node = (id: string) => [...ui.container.querySelectorAll<HTMLButtonElement>(".office-graph button")]
    .find(button => button.querySelector("bdi")?.textContent === id)!;
  const outside = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-outside="${id}"]`)!;
  return { ui, node, outside };
}

it("keeps the keyboard focus on the chosen seat when the graph re-centres on it", () => {
  const { ui, node } = open();
  try {
    // Downstream seat: it moves from the right column to the middle.
    node("a").focus();
    click(node("a"));
    expect(node("a").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(node("a"));
    // Upstream seat: it moves from the left column to the middle.
    node("hub").focus();
    click(node("hub"));
    expect(node("hub").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(node("hub"));
  } finally { ui.unmount(); }
});

it("leaves the focus where it is when the selection changes outside the graph", () => {
  const { ui, node, outside } = open();
  try {
    // Choosing the seat that is already in the middle changes nothing, also not later.
    node("hub").focus();
    click(node("hub"));
    expect(document.activeElement).toBe(node("hub"));
    for (const id of ["first", "hub"]) {
      outside(id).focus();
      click(outside(id));
      expect(node(id).getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(outside(id));
    }
  } finally { ui.unmount(); }
});

it("keeps the page buttons focusable at the first and the last page, where they only ignore the press", () => {
  // Five seats wait for the hub: two pages of four.
  const { ui } = open([...seats, ...["c", "d", "e"].map(id => seat(id, ["hub"]))]);
  try {
    const [previous, next] = ui.container.querySelectorAll<HTMLButtonElement>(".office-controls button[aria-label]");
    const page = () => ui.container.querySelector(".office-controls output")!.textContent;
    const off = (button: HTMLButtonElement) => button.getAttribute("aria-disabled") === "true";
    // They turn pages of seats. The floor's search owns the "previous / next match" names.
    expect([previous, next].map(button => button.getAttribute("aria-label")))
      .toEqual([t("missions.fleet.previous"), t("missions.fleet.next")]);
    expect([page(), off(previous), off(next)]).toEqual(["1/2", true, false]);
    click(previous);
    expect(page()).toBe("1/2");
    next.focus();
    click(next);
    click(next);
    expect([page(), off(previous), off(next)]).toEqual(["2/2", false, true]);
    // A `disabled` button loses the focus in WebKit here, and Escape no longer closes the tool.
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    click(previous);
    expect([page(), previous.disabled]).toEqual(["1/2", false]);
  } finally { ui.unmount(); }
});

it("shows the plain picture while the WebGL context is lost and the same canvas again once it is back", async () => {
  // The scene is replaced: this is about what the page shows while the scene reports its context lost.
  let away: ((lost: boolean) => void) | undefined;
  vi.stubGlobal("WebGL2RenderingContext", class {});
  vi.doMock("./officeGraphScene", () => ({
    createGraphScene: (_canvas: unknown, _fallback: unknown, report: typeof away) => {
      away = report;
      return { draw() {}, dispose() {} };
    },
  }));
  onTestFinished(() => { vi.doUnmock("./officeGraphScene"); vi.unstubAllGlobals(); });
  const { ui } = open();
  await vi.waitFor(() => expect(away).toBeTypeOf("function"));
  const graph = ui.container.querySelector(".office-graph")!;
  const canvas = graph.querySelector("canvas")!;
  const seats = graph.querySelectorAll("button[aria-pressed]").length;
  const picture = () => ({ canvas: graph.querySelector("canvas"), hidden: canvas.hidden, circles: graph.querySelectorAll("svg circle").length });
  expect(picture()).toEqual({ canvas, hidden: false, circles: 0 });

  act(() => away!(true));
  expect(picture()).toEqual({ canvas, hidden: true, circles: seats });
  act(() => away!(false));
  expect(picture()).toEqual({ canvas, hidden: false, circles: 0 });
});

it("puts each seat's relation to the chosen one at the start of its name, and none on the chosen seat", () => {
  // The hub follows "done" and "first" and still waits for "first"; "a" and "b" follow the hub, and "b" still waits for it.
  const { ui, node } = open([seat("done", []), seat("first", []), { ...seat("hub", ["done", "first"]), waitingFor: ["first"] },
    seat("a", ["hub"]), { ...seat("b", ["hub"]), waitingFor: ["hub"] }]);
  const relation = (id: string) => node(id).querySelector(".mission-visually-hidden")?.textContent;
  expect(relation("done")).toBe(t("missions.office.upstream") + " · ");
  expect(relation("first")).toBe(t("missions.office.waitingFor") + " · ");
  expect(relation("a")).toBe(t("missions.office.downstream") + " · ");
  expect(relation("b")).toBe(t("missions.office.downstream") + " · " + t("missions.flow.waiting") + " · ");
  expect(relation("hub")).toBeUndefined(); // aria-pressed marks it
  expect(node("a").textContent).toBe(t("missions.office.downstream") + " · a");
  // The lines tell a waiting relation apart without colour: thick and solid, the others thin and dashed.
  const lines = [...ui.container.querySelectorAll(".office-graph svg > path")].map(path =>
    path.getAttribute("stroke-width") + (path.getAttribute("stroke-dasharray") ? " dashed" : " solid"));
  expect(lines).toEqual(["2 dashed", "4 solid", "2 dashed", "4 solid"]);

  // Re-centred on "a", the hub is what comes before it.
  click(node("a"));
  expect(relation("hub")).toBe(t("missions.office.upstream") + " · ");
  expect(relation("a")).toBeUndefined();
});

it("asks for the scene module again after a failed load: under a new query where the browser named the address, plainly where it did not", async () => {
  const address = location.origin + "/assets/officeGraphScene.js";
  const module = {} as typeof import("./officeGraphScene");
  // Chromium: the error ends with the address, and that address is refused for the life of the page.
  const asked: (string | undefined)[] = [];
  let online = false;
  const load = sceneLoader(async at => {
    asked.push(at);
    if (!online) throw new TypeError("Failed to fetch dynamically imported module: " + (at ?? address));
    return module;
  });
  const first = load();
  expect(load()).toBe(first); // React's double effect in development shares one fetch
  await expect(first).rejects.toThrow("Failed to fetch");
  await expect(load()).rejects.toThrow("Failed to fetch"); // still offline: that try's address is refused as well
  online = true;
  await expect(load()).resolves.toBe(module);
  expect(load()).toBe(load()); // loaded: the same module from then on, without asking
  expect(asked).toEqual([undefined, address + "?retry=1", address + "?retry=2"]);

  // WebKit names no address and fetches the same one again by itself. An address of another site is never imported.
  for (const message of ["Importing a module script failed.", "Failed to fetch dynamically imported module: https://elsewhere.example/scene.js"]) {
    const plain: (string | undefined)[] = [];
    const again = sceneLoader(async at => { plain.push(at); throw new TypeError(message); });
    await expect(again()).rejects.toThrow(message);
    await expect(again()).rejects.toThrow(message);
    expect(plain).toEqual([undefined, undefined]);
  }
});

it("asks for the scene module again while the graph stays open: a few times, further apart, and not after it was told to stop", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  // Two more failures, then it loads: asked after 2 s, 4 s and 8 s, reported once, never asked again.
  let failures = 2;
  const load = vi.fn(async () => { if (failures-- > 0) throw new Error("offline"); });
  const loaded = vi.fn();
  onTestFinished(retryScene(load, loaded));
  await vi.advanceTimersByTimeAsync(1_999);
  expect(load).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_000);
  expect([load.mock.calls.length, loaded.mock.calls.length]).toEqual([2, 0]);
  await vi.advanceTimersByTimeAsync(8_000);
  expect([load.mock.calls.length, loaded.mock.calls.length]).toEqual([3, 1]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect([load.mock.calls.length, loaded.mock.calls.length]).toEqual([3, 1]);

  // It never loads: five tries within a minute, then none (the next opening of the graph is the next try).
  const never = vi.fn(async () => { throw new Error("offline"); });
  onTestFinished(retryScene(never, loaded));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(never).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(600_000);
  expect([never.mock.calls.length, loaded.mock.calls.length]).toEqual([5, 1]);

  // The graph was closed: no further try, and a load already under way reports nothing.
  let finish = () => {};
  const slow = vi.fn(() => new Promise<void>(done => { finish = done; }));
  const late = vi.fn();
  const stop = retryScene(slow, late);
  await vi.advanceTimersByTimeAsync(2_000);
  stop();
  finish();
  await vi.advanceTimersByTimeAsync(600_000);
  expect([slow.mock.calls.length, late.mock.calls.length]).toEqual([1, 0]);
});

it("starts the tries over once all five failed, when the network is back or the page is shown again: not earlier, not while hidden, not after it was told to stop", async () => {
  vi.useFakeTimers();
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  onTestFinished(() => { vi.useRealTimers(); Reflect.deleteProperty(document, "hidden"); });
  const signs = (...from: ("online" | "visibilitychange")[]) => from.forEach(sign =>
    (sign === "online" ? window : document).dispatchEvent(new Event(sign)));
  let works = false;
  const load = vi.fn(async () => { if (!works) throw new Error("offline"); });
  const loaded = vi.fn();
  onTestFinished(retryScene(load, loaded));
  // Signs during the first five tries change nothing: the tries stay 2, 4, 8, 16 and 30 s apart.
  await vi.advanceTimersByTimeAsync(2_000);
  signs("online", "visibilitychange");
  await vi.advanceTimersByTimeAsync(3_999);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(54_001);
  expect(load).toHaveBeenCalledTimes(5);
  // All five failed. Nothing runs by itself, and a sign that comes while the page is hidden starts nothing.
  await vi.advanceTimersByTimeAsync(600_000);
  hidden = true;
  signs("online", "visibilitychange");
  await vi.advanceTimersByTimeAsync(600_000);
  expect([load.mock.calls.length, vi.getTimerCount()]).toEqual([5, 0]);
  // The page is shown again: five more tries, as far apart as the first ones; a second sign meanwhile adds none.
  hidden = false;
  signs("visibilitychange");
  await vi.advanceTimersByTimeAsync(1_999);
  expect(load).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(1);
  expect(load).toHaveBeenCalledTimes(6);
  signs("online", "visibilitychange");
  await vi.advanceTimersByTimeAsync(600_000);
  expect([load.mock.calls.length, vi.getTimerCount()]).toEqual([10, 0]);
  // The network is back and the module loads on the first of the new tries: told once, and no try after that.
  works = true;
  signs("online");
  await vi.advanceTimersByTimeAsync(2_000);
  expect([load.mock.calls.length, loaded.mock.calls.length]).toEqual([11, 1]);
  signs("online", "visibilitychange");
  await vi.advanceTimersByTimeAsync(600_000);
  expect([load.mock.calls.length, loaded.mock.calls.length, vi.getTimerCount()]).toEqual([11, 1, 0]);

  // The graph was closed after its tries were used up: a later sign asks for nothing.
  const never = vi.fn(async () => { throw new Error("offline"); });
  const stop = retryScene(never, loaded);
  await vi.advanceTimersByTimeAsync(60_000);
  stop();
  signs("online", "visibilitychange");
  await vi.advanceTimersByTimeAsync(600_000);
  expect([never.mock.calls.length, vi.getTimerCount()]).toEqual([5, 0]);
});
