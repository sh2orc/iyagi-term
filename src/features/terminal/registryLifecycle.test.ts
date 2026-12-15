import { describe, expect, it, vi } from "vitest";
import {
  TerminalRegistry,
  type MountPoint,
  type RegistryDom,
  type TerminalLike,
} from "./registry";

function fakeTerminal(): TerminalLike {
  return {
    open: () => undefined,
    write: () => undefined,
    resize: () => undefined,
    dispose: () => undefined,
    onData: () => ({ dispose: () => undefined }),
    hasSelection: () => false,
    getSelection: () => "",
    attachCustomKeyEventHandler: () => undefined,
    loadAddon: () => undefined,
    element: null,
  };
}

describe("TerminalRegistry mount lifecycle", () => {
  it("reattaches an orphaned xterm host after React replaces its pane DOM", () => {
    const dom: RegistryDom = {
      className: "",
      parentElement: null,
      remove: vi.fn(() => {
        dom.parentElement = null;
      }),
    };
    const appendA = vi.fn(() => {
      dom.parentElement = parentA as never;
    });
    const appendB = vi.fn(() => {
      dom.parentElement = parentB as never;
    });
    const parentA: MountPoint = {
      appendChild: appendA,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    } as MountPoint;
    const parentB: MountPoint = {
      appendChild: appendB,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    } as MountPoint;
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: () => dom,
    });
    const entry = registry.acquire("view-1");

    entry.mount(parentA);
    // Simulate WebKit/React removing the old host without the effect cleanup.
    dom.parentElement = null;
    entry.mount(parentB);

    expect(appendA).toHaveBeenCalledTimes(1);
    expect(appendB).toHaveBeenCalledTimes(1);
    expect(dom.remove).toHaveBeenCalledTimes(1);
    expect(dom.parentElement).toBe(parentB);
  });

  it("does not append twice while the same host is still connected", () => {
    const dom: RegistryDom = { className: "", parentElement: null, remove: vi.fn() };
    const append = vi.fn(() => {
      dom.parentElement = parent as never;
    });
    const parent: MountPoint = {
      appendChild: append,
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    } as MountPoint;
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: () => dom });
    const entry = registry.acquire("view-1");

    entry.mount(parent);
    entry.mount(parent);

    expect(append).toHaveBeenCalledTimes(1);
  });
});

describe("TerminalRegistry repeated mounts", () => {
  it("keeps listeners, observers and scheduled work bounded across repeated mounts", () => {
    const listeners = new Set<() => void>();
    const cell = { width: 8, height: 16 };
    const terminal: TerminalLike = {
      ...fakeTerminal(),
      _core: { _renderService: { dimensions: { css: { cell } } } },
      onRender: (listener: () => void) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    } as TerminalLike;
    const observers: { active: boolean; observe(): void; unobserve(): void; disconnect(): void }[] = [];
    const frames = new Map<number, () => void>();
    const timers = new Map<number, () => void>();
    let nextId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
      frames.set(++nextId, callback);
      return nextId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    vi.stubGlobal("setTimeout", (callback: () => void) => {
      timers.set(++nextId, callback);
      return nextId;
    });
    vi.stubGlobal("clearTimeout", (id: number) => { timers.delete(id); });
    const renderer = { dispose: vi.fn() };
    const registry = new TerminalRegistry({
      createTerminal: () => terminal,
      createDom: () => ({ className: "", parentElement: null, remove: vi.fn() }),
      createFitAddon: () => ({ proposeDimensions: () => ({ cols: 80, rows: 24 }) }),
      createResizeObserver: () => {
        const observer = {
          active: false,
          observe() { this.active = true; },
          unobserve() { this.active = false; },
          disconnect() { this.active = false; },
        };
        observers.push(observer);
        return observer;
      },
      createRenderer: () => renderer,
    });
    const entry = registry.acquire("view-1");
    const parent = {
      appendChild: vi.fn(),
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    } as unknown as MountPoint;
    try {
      for (let index = 0; index < 10; index += 1) {
        entry.mount(parent);
        expect(listeners.size).toBe(1);
        expect(observers.filter(observer => observer.active)).toHaveLength(1);
        expect(timers.size).toBe(0);
        cell.width += 1;
        for (const listener of [...listeners]) listener();
        expect(frames.size).toBe(1);
        entry.unmount();
        expect(listeners.size).toBe(0);
        expect(observers.every(observer => !observer.active)).toBe(true);
        expect(frames.size).toBe(0);
        expect(timers.size).toBe(1);
      }
      expect(observers).toHaveLength(10);
      expect(renderer.dispose).not.toHaveBeenCalled();
      registry.disposeAll();
      expect(renderer.dispose).toHaveBeenCalledTimes(1);
      expect(timers.size).toBe(0);
      expect(frames.size).toBe(0);
      expect(listeners.size).toBe(0);
    } finally {
      registry.disposeAll();
      vi.unstubAllGlobals();
    }
  });
});

describe("TerminalRegistry onOpen cleanup", () => {
  it("runs the onOpen disposer exactly once, before the terminal is disposed", () => {
    const order: string[] = [];
    const registry = new TerminalRegistry({
      createTerminal: () => ({ ...fakeTerminal(), dispose: () => order.push("terminal") }),
      createDom: () => ({ className: "", parentElement: null, remove: vi.fn() }),
      onOpen: () => () => order.push("hook"),
    });
    const entry = registry.acquire("view-1");
    entry.dispose();
    entry.dispose(); // idempotent: neither the hook nor the terminal is disposed twice
    expect(order).toEqual(["hook", "terminal"]);
  });

  it("tolerates hooks that return nothing or throw", () => {
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: () => ({ className: "", parentElement: null, remove: vi.fn() }),
      onOpen: () => undefined,
    });
    expect(() => registry.acquire("v").dispose()).not.toThrow();
    const throwing = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: () => ({ className: "", parentElement: null, remove: vi.fn() }),
      onOpen: () => () => {
        throw new Error("hook failed");
      },
    });
    expect(() => throwing.acquire("v").dispose()).not.toThrow();
    expect(throwing.liveCount).toBe(0);
  });
});
