/**
 * 렌더러 유지(LRU) 계약 — 탭 전환을 매끄럽게 하는 핵심.
 *
 * 숨겨도(unmount) WebGL 렌더러를 살려 두고 재부착 때 캐시와 화면을 갱신한다.
 * 다만 브라우저의 WebGL 컨텍스트 예산을 넘기지 않도록 상한을
 * 두고, 초과분은 가장 오래된 "숨은" pane의 렌더러부터만 회수한다(보이는 pane은
 * 절대 건드리지 않는다).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RENDERER_HIDDEN_TTL_MS,
  TerminalRegistry,
  type MountPoint,
  type RegistryDom,
  type RendererFactory,
  type RendererHooks,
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

function makeDom(): RegistryDom {
  const dom: RegistryDom = {
    className: "",
    parentElement: null,
    remove: vi.fn(() => {
      dom.parentElement = null;
    }),
  };
  return dom;
}

function makeParent(): MountPoint {
  const parent = {
    appendChild: vi.fn((node: RegistryDom) => {
      node.parentElement = parent as never;
    }),
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  };
  return parent as unknown as MountPoint;
}

/** dispose를 세는 렌더러 팩토리. */
function trackingRenderers() {
  let created = 0;
  const disposedIds: number[] = [];
  const factory = () => {
    const id = created;
    created += 1;
    return { dispose: () => disposedIds.push(id) };
  };
  return { factory, disposedIds, createdCount: () => created };
}

describe("TerminalRegistry WebGL 지연 로드", () => {
  it("여러 pane이 한 번만 요청하고 완료 시점에 보이는 터미널에만 붙인다", async () => {
    let finish!: (factory: RendererFactory) => void;
    const loadRenderer = vi.fn(() => new Promise<RendererFactory>(resolve => { finish = resolve; }));
    const create = vi.fn<RendererFactory>(() => ({ dispose: vi.fn() }));
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal, createDom: makeDom, loadRenderer, rendererEnabled: false,
    });
    const hidden = registry.acquire("hidden");
    hidden.mount(makeParent());
    expect(loadRenderer).not.toHaveBeenCalled();
    registry.setRendererEnabled(true);
    const closed = registry.acquire("closed");
    closed.mount(makeParent());
    const visible = registry.acquire("visible");
    visible.mount(makeParent());
    hidden.unmount();
    closed.dispose();
    expect(loadRenderer).toHaveBeenCalledTimes(1);
    finish(create);
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toBe(visible.terminal);
    hidden.mount(makeParent());
    expect(create.mock.calls[1][0]).toBe(hidden.terminal);
    expect(loadRenderer).toHaveBeenCalledTimes(1);
    registry.disposeAll();
  });

  it("로딩 중 GPU를 끄면 다시 켤 때까지 DOM을 유지한다", async () => {
    const renderers = trackingRenderers();
    const loadRenderer = vi.fn(async () => renderers.factory);
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: makeDom, loadRenderer });
    registry.acquire("v1").mount(makeParent());
    registry.setRendererEnabled(false);
    await Promise.resolve();
    expect(renderers.createdCount()).toBe(0);
    registry.setRendererEnabled(true);
    expect(renderers.createdCount()).toBe(1);
    expect(loadRenderer).toHaveBeenCalledTimes(1);
    registry.disposeAll();
  });

  it("로드 실패 시 다음 표시에서 재시도하되 GPU 미지원이면 더 요청하지 않는다", async () => {
    const loadRenderer = vi.fn(async () => null).mockRejectedValueOnce(new Error("offline"));
    const registry = new TerminalRegistry({ createTerminal: fakeTerminal, createDom: makeDom, loadRenderer });
    const pane = registry.acquire("v1");
    for (const requests of [1, 2, 2]) {
      pane.mount(makeParent());
      await Promise.resolve();
      expect(loadRenderer).toHaveBeenCalledTimes(requests);
      expect(registry.liveRendererCount).toBe(0);
      pane.unmount();
    }
    registry.disposeAll();
  });
});

describe("TerminalRegistry 렌더러 유지(LRU)", () => {
  it("같은 크기로 복귀하거나 부모가 바뀌어도 유지한 GPU 캐시와 전체 화면을 갱신한다", () => {
    const terminal = { ...fakeTerminal(), rows: 24, refresh: vi.fn() };
    const refreshRenderer = vi.fn();
    const createRenderer = vi.fn(() => ({ dispose: vi.fn(), refresh: refreshRenderer }));
    const registry = new TerminalRegistry({
      createTerminal: () => terminal,
      createDom: makeDom,
      createRenderer,
    });
    const entry = registry.acquire("v1");
    const parent = makeParent();
    entry.mount(parent);
    expect(refreshRenderer).not.toHaveBeenCalled();
    terminal.refresh.mockClear();

    entry.unmount();
    entry.mount(parent);
    expect(refreshRenderer).toHaveBeenCalledTimes(1);
    expect(terminal.refresh).toHaveBeenLastCalledWith(0, 23);

    // 단순 refit은 캐시를 버리지 않는다.
    entry.mount(parent);
    expect(refreshRenderer).toHaveBeenCalledTimes(1);
    expect(terminal.refresh).toHaveBeenCalledTimes(1);

    // cleanup 없이 다른 host로 옮기는 경로도 같은 복구가 필요하다.
    entry.mount(makeParent());
    expect(refreshRenderer).toHaveBeenCalledTimes(2);
    expect(terminal.refresh).toHaveBeenCalledTimes(2);
    expect(createRenderer).toHaveBeenCalledTimes(1);
    registry.disposeAll();
  });

  it("재부착은 그 렌더러만 다시 그리고, 다른 pane과 함께 쓰는 아틀라스는 복구 때만 비운다", () => {
    const refresh = vi.fn();
    const reattach = vi.fn();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: () => ({ dispose: vi.fn(), refresh, reattach }),
    });
    const entry = registry.acquire("v1");
    entry.mount(makeParent());
    entry.unmount();
    entry.mount(makeParent());
    // 분할처럼 cleanup 없이 다른 host로 옮기는 재부착도 같다.
    entry.mount(makeParent());
    expect(reattach).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();

    registry.refreshRenderers();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reattach).toHaveBeenCalledTimes(2);
    registry.disposeAll();
  });

  it("숨겨도 렌더러를 폐기하지 않고, 재부착 때 재생성하지 않는다", () => {
    const renderers = trackingRenderers();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: renderers.factory,
    });
    const entry = registry.acquire("v1");
    entry.mount(makeParent());
    expect(renderers.createdCount()).toBe(1);
    expect(registry.liveRendererCount).toBe(1);

    entry.unmount();
    // 숨겨도 살아 있다 — 폐기되지 않았다.
    expect(renderers.disposedIds).toEqual([]);
    expect(registry.liveRendererCount).toBe(1);

    entry.mount(makeParent());
    // 재부착: 새 렌더러를 만들지 않고 그대로 쓴다.
    expect(renderers.createdCount()).toBe(1);
    expect(registry.liveRendererCount).toBe(1);
  });

  it("dispose는 렌더러를 회수하고, 렌더러 끄기는 유지분까지 해제한다", () => {
    const renderers = trackingRenderers();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: renderers.factory,
    });
    const a = registry.acquire("a");
    a.mount(makeParent());
    a.unmount(); // 숨김(렌더러 유지)
    expect(registry.liveRendererCount).toBe(1);
    a.dispose();
    expect(renderers.disposedIds.length).toBe(1);
    expect(registry.liveRendererCount).toBe(0);

    // 렌더러 끄기: 숨어서 유지 중이던 것도 즉시 해제한다.
    const b = registry.acquire("b");
    b.mount(makeParent());
    b.unmount();
    expect(registry.liveRendererCount).toBe(1);
    registry.setRendererEnabled(false);
    expect(registry.liveRendererCount).toBe(0);
  });

  it("상한을 넘으면 가장 오래된 숨은 pane부터 회수하고, 보이는 pane은 지킨다", () => {
    const renderers = trackingRenderers();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: renderers.factory,
    });

    // 보이는(계속 mount된) pane 8개 — 렌더러 id 0..7. 절대 회수되면 안 된다.
    for (let i = 0; i < 8; i += 1) {
      registry.acquire(`vis-${i}`).mount(makeParent());
    }
    expect(registry.liveRendererCount).toBe(8);

    // 숨은 pane을 계속 만들어(렌더러 id 8..15) 상한(12)을 넘긴다.
    for (let i = 0; i < 8; i += 1) {
      const entry = registry.acquire(`hid-${i}`);
      entry.mount(makeParent());
      entry.unmount(); // 숨김
    }

    // 살아 있는 렌더러는 정확히 상한만큼(12): 보이는 8 + 가장 최근 숨은 4.
    expect(registry.liveRendererCount).toBe(12);
    // 회수된 것은 가장 오래된 숨은 pane 4개(id 8..11)뿐 — 보이는 8개(id 0..7)는
    // 하나도 폐기되지 않았다.
    expect(renderers.disposedIds).toEqual([8, 9, 10, 11]);
  });
});

describe("TerminalRegistry 렌더러 컨텍스트 상실(WebGL onDead)", () => {
  /**
   * 컨텍스트를 잃은 WebGL 애드온은 스스로 폐기되며 hooks.onDead를 부른다.
   * 래퍼가 살아 있는 채로 남으면 syncRenderer의 `if (this.renderer) return`에
   * 걸려 그 pane은 영영 DOM 렌더러에 갇히고 LRU 예산도 잘못 센다.
   */
  function contextLossHarness() {
    let created = 0;
    const disposedIds: number[] = [];
    let hooks: RendererHooks | null = null;
    const factory: RendererFactory = (_terminal, h) => {
      hooks = h;
      const id = created;
      created += 1;
      return { dispose: () => disposedIds.push(id) };
    };
    const onFallback = vi.fn();
    factory.onFallback = onFallback;
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: factory,
    });
    return {
      registry,
      disposedIds,
      onFallback,
      createdCount: () => created,
      /** 애드온이 onContextLoss에서 dispose+onDead를 치는 순간을 흉내 낸다. */
      loseContext: () => hooks!.onDead?.(),
    };
  }

  it("죽음을 알리면 더 살아 있다고 세지 않는다(hasLiveRenderer/LRU 계정)", () => {
    const h = contextLossHarness();
    const entry = h.registry.acquire("v1");
    entry.mount(makeParent());
    expect(h.registry.liveRendererCount).toBe(1);

    h.loseContext();
    expect(h.registry.liveRendererCount).toBe(0);
  });

  it("죽어도 visible 상태에서 즉시 재생성하지 않고, 다음 mount가 다시 만든다", () => {
    const h = contextLossHarness();
    const entry = h.registry.acquire("v1");
    entry.mount(makeParent());
    expect(h.createdCount()).toBe(1);

    // 컨텍스트 상실 — DOM 렌더러로 물러난 화면을 유지한 채 재생성 루프를 돌지
    // 않는다(syncRenderer는 mount/설정 변경 때만 온다).
    h.loseContext();
    expect(h.createdCount()).toBe(1);

    // 탭 복귀(unmount → mount): 래퍼가 비워졌으므로 팩토리가 다시 불린다.
    entry.unmount();
    entry.mount(makeParent());
    expect(h.createdCount()).toBe(2);
    expect(h.registry.liveRendererCount).toBe(1);
  });

  it("보이는 pane에 렌더러를 만들지 못하면 DOM 대체를 알린다", () => {
    const onFallback = vi.fn();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: Object.assign(() => null, { onFallback }),
    });
    registry.acquire("v1").mount(makeParent());
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  describe("재시도 예산(2s → 8s → 30s)", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** 만들자마자 잃기를 세 번 — 재시도가 매번 새 렌더러를 만든다. */
    function exhaust(h: ReturnType<typeof contextLossHarness>): void {
      for (const delay of [2000, 8000, 30000]) {
        h.loseContext();
        vi.advanceTimersByTime(delay);
      }
    }

    it("만들자마자 계속 잃으면 세 번에서 멈추고 DOM 렌더러에 머문다(다음 mount가 한 번 더 시도)", () => {
      const h = contextLossHarness();
      const entry = h.registry.acquire("v1");
      entry.mount(makeParent());
      exhaust(h);
      expect(h.createdCount()).toBe(4);

      // 재생성 성공이 예산을 되돌리면 여기서 "상실 → DOM → 재생성"이 끝없이 돈다.
      h.loseContext();
      vi.advanceTimersByTime(120_000);
      expect(h.createdCount()).toBe(4);
      expect(h.registry.liveRendererCount).toBe(0);

      entry.unmount();
      entry.mount(makeParent());
      expect(h.createdCount()).toBe(5);
    });

    it("재시도를 다 써 DOM 렌더러에 머물 때만 대체를 알리고, 숨은 pane은 알리지 않는다", () => {
      const h = contextLossHarness();
      const entry = h.registry.acquire("v1");
      entry.mount(makeParent());
      exhaust(h);
      expect(h.onFallback).not.toHaveBeenCalled();

      h.loseContext();
      expect(h.onFallback).toHaveBeenCalledTimes(1);

      // 다시 보이면 새로 만든다 — 숨은 채 잃은 것은 다음 mount가 되살리므로 알리지 않는다.
      entry.unmount();
      entry.mount(makeParent());
      entry.unmount();
      h.loseContext();
      expect(h.onFallback).toHaveBeenCalledTimes(1);
    });

    it("충분히(60초) 버틴 렌더러를 잃으면 새 사고로 보고 예산을 되돌린다", () => {
      const h = contextLossHarness();
      const entry = h.registry.acquire("v1");
      entry.mount(makeParent());
      exhaust(h);
      expect(h.createdCount()).toBe(4);

      vi.advanceTimersByTime(60_000);
      h.loseContext();
      vi.advanceTimersByTime(2000);
      expect(h.createdCount()).toBe(5);
      expect(h.registry.liveRendererCount).toBe(1);
    });
  });
});

describe("TerminalRegistry 글리프 다시 올리기", () => {
  function setup() {
    const renderers: Array<{ dispose: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; lost: boolean }> = [];
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: () => {
        const renderer = { dispose: vi.fn(), refresh: vi.fn(), lost: false };
        renderers.push(renderer);
        return { ...renderer, isLost: () => renderer.lost };
      },
    });
    return { registry, renderers };
  }

  it("보이는 pane의 렌더러만 갱신한다(숨은 것은 다음 mount가 한다)", () => {
    const { registry, renderers } = setup();
    registry.acquire("v1").mount(makeParent());
    const hidden = registry.acquire("v2");
    hidden.mount(makeParent());
    hidden.unmount();

    registry.refreshRenderers();
    expect(renderers[0].refresh).toHaveBeenCalledTimes(1);
    expect(renderers[1].refresh).not.toHaveBeenCalled();
    registry.disposeAll();
  });

  it("메모리 압력이 풀리면 한 번 갱신하고, 그대로인 샘플에는 하지 않는다", () => {
    const { registry, renderers } = setup();
    registry.acquire("v1").mount(makeParent());
    registry.setMemoryPressure("NORMAL");
    registry.setMemoryPressure("WARNING");
    registry.setMemoryPressure("CRITICAL");
    expect(renderers[0].refresh).not.toHaveBeenCalled();
    registry.setMemoryPressure("NORMAL");
    registry.setMemoryPressure("NORMAL");
    expect(renderers[0].refresh).toHaveBeenCalledTimes(1);
    registry.disposeAll();
  });

  it("숨은 동안 컨텍스트를 잃은 렌더러는 돌아올 때 새로 만든다", () => {
    const { registry, renderers } = setup();
    const entry = registry.acquire("v1");
    entry.mount(makeParent());
    entry.unmount();
    renderers[0].lost = true;

    entry.mount(makeParent());
    expect(renderers).toHaveLength(2);
    expect(renderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(registry.liveRendererCount).toBe(1);
    registry.disposeAll();
  });

  it("보이는 동안 컨텍스트를 잃었다면 복구 시 기다리지 않고 교체한다", () => {
    const { registry, renderers } = setup();
    registry.acquire("v1").mount(makeParent());
    renderers[0].lost = true;

    registry.refreshRenderers();
    expect(renderers).toHaveLength(2);
    expect(renderers[0].dispose).toHaveBeenCalledTimes(1);
    expect(registry.liveRendererCount).toBe(1);
    registry.disposeAll();
  });

  it("한 pane의 갱신 실패가 다른 pane 복구를 막지 않고 재시도한다", () => {
    vi.useFakeTimers();
    const { registry, renderers } = setup();
    try {
      registry.acquire("v1").mount(makeParent());
      registry.acquire("v2").mount(makeParent());
      renderers[0].refresh.mockImplementationOnce(() => { throw new Error("lost GPU"); });

      registry.refreshRenderers();
      expect(renderers[0].dispose).toHaveBeenCalledTimes(1);
      expect(renderers[1].refresh).toHaveBeenCalledTimes(1);
      expect(registry.liveRendererCount).toBe(1);
      vi.advanceTimersByTime(2000);
      expect(renderers).toHaveLength(3);
      expect(registry.liveRendererCount).toBe(2);
    } finally {
      registry.disposeAll();
      vi.useRealTimers();
    }
  });
});

describe("TerminalRegistry 렌더러 예산 — 메모리 압력", () => {
  function budgetRegistry() {
    const renderers = trackingRenderers();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: renderers.factory,
    });
    return { registry, renderers };
  }

  it("WARNING 이상이면 숨은 pane의 렌더러를 곧바로 회수하고, 보이는 pane은 지킨다", () => {
    const { registry, renderers } = budgetRegistry();
    // 보이는 pane(렌더러 0)과 숨은 pane 둘(1·2) — 상한(12)보다 훨씬 적다.
    registry.acquire("vis").mount(makeParent());
    for (const id of ["hid-1", "hid-2"]) {
      const entry = registry.acquire(id);
      entry.mount(makeParent());
      entry.unmount();
    }
    expect(registry.liveRendererCount).toBe(3);

    registry.setMemoryPressure("WARNING");
    expect(renderers.disposedIds).toEqual([1, 2]);
    expect(registry.liveRendererCount).toBe(1); // 보이는 pane의 것만 남는다

    // 같은 판정(WARNING → CRITICAL 모두 빠듯함)의 반복 호출은 아무것도 하지 않는다.
    registry.setMemoryPressure("CRITICAL");
    registry.setMemoryPressure("CRITICAL");
    expect(renderers.disposedIds).toEqual([1, 2]);
    expect(registry.liveRendererCount).toBe(1);
    registry.disposeAll();
  });

  it("빠듯한 동안 숨기는 pane은 그 자리에서 놓고, 다시 보이면 새로 만든다", () => {
    const { registry, renderers } = budgetRegistry();
    registry.setMemoryPressure("CRITICAL");
    const entry = registry.acquire("v1");
    entry.mount(makeParent()); // 렌더러 0 — 보이는 pane은 압력과 무관하게 만든다
    expect(registry.liveRendererCount).toBe(1);

    entry.unmount();
    expect(renderers.disposedIds).toEqual([0]);
    expect(registry.liveRendererCount).toBe(0);

    entry.mount(makeParent());
    expect(renderers.createdCount()).toBe(2);
    expect(registry.liveRendererCount).toBe(1);
    registry.disposeAll();
  });

  it("NORMAL(또는 샘플 없음)로 돌아오면 숨겨도 다시 살려 둔다", () => {
    const { registry, renderers } = budgetRegistry();
    registry.setMemoryPressure("WARNING");
    registry.setMemoryPressure("NORMAL");
    const a = registry.acquire("a");
    a.mount(makeParent());
    a.unmount();
    expect(renderers.disposedIds).toEqual([]);
    expect(registry.liveRendererCount).toBe(1);

    registry.setMemoryPressure("WARNING");
    expect(renderers.disposedIds).toEqual([0]);
    registry.setMemoryPressure(null);
    const b = registry.acquire("b");
    b.mount(makeParent());
    b.unmount();
    expect(renderers.disposedIds).toEqual([0]);
    expect(registry.liveRendererCount).toBe(1);
    registry.disposeAll();
  });
});

describe("TerminalRegistry 렌더러 예산 — 오래 숨은 pane(RENDERER_HIDDEN_TTL_MS)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function budgetRegistry() {
    const renderers = trackingRenderers();
    const registry = new TerminalRegistry({
      createTerminal: fakeTerminal,
      createDom: makeDom,
      createRenderer: renderers.factory,
    });
    return { registry, renderers };
  }

  it("5분 넘게 숨은 pane의 렌더러를 놓고, 그 전에 다시 보인 pane의 것은 그대로 쓴다", () => {
    const { registry, renderers } = budgetRegistry();
    const a = registry.acquire("a");
    a.mount(makeParent()); // 렌더러 0
    a.unmount();
    vi.advanceTimersByTime(2 * 60_000);
    const b = registry.acquire("b");
    b.mount(makeParent()); // 렌더러 1
    b.unmount();

    // a가 숨은 지 5분 — a만 회수한다(b는 아직 3분).
    vi.advanceTimersByTime(RENDERER_HIDDEN_TTL_MS - 2 * 60_000);
    expect(renderers.disposedIds).toEqual([0]);
    expect(registry.liveRendererCount).toBe(1);

    // b가 만료되기 전에 다시 보인다 — 새로 만들지 않고 그대로 재부착한다.
    vi.advanceTimersByTime(60_000);
    b.mount(makeParent());
    vi.advanceTimersByTime(RENDERER_HIDDEN_TTL_MS * 2);
    expect(renderers.disposedIds).toEqual([0]);
    expect(renderers.createdCount()).toBe(2);
    expect(registry.liveRendererCount).toBe(1);

    // 회수된 a는 다시 보이면 새로 만든다.
    a.mount(makeParent());
    expect(renderers.createdCount()).toBe(3);
    registry.disposeAll();
  });

  it("숨은 채 렌더러를 쥔 pane이 없으면 타이머를 걸어 두지 않는다", () => {
    const { registry } = budgetRegistry();
    const entry = registry.acquire("v1");
    entry.mount(makeParent());
    expect(vi.getTimerCount()).toBe(0);
    entry.unmount();
    expect(vi.getTimerCount()).toBe(1);
    // 다시 보이면 겨눌 만료가 없다 — 타이머를 푼다.
    entry.mount(makeParent());
    expect(vi.getTimerCount()).toBe(0);
    entry.unmount();
    expect(vi.getTimerCount()).toBe(1);
    // 압력으로 이미 회수했으면 시간 회수는 할 일이 없다.
    registry.setMemoryPressure("WARNING");
    expect(vi.getTimerCount()).toBe(0);
    registry.disposeAll();
  });

  it("터미널 100개를 일괄 폐기할 때 남은 렌더러를 매번 재검사하지 않는다", () => {
    const { registry, renderers } = budgetRegistry();
    const entries = Array.from({ length: 100 }, (_, i) => registry.acquire(String(i)));
    for (const entry of entries) {
      entry.mount(makeParent());
      entry.unmount();
    }
    const checks = vi.spyOn(Object.getPrototypeOf(entries[0]), "hasLiveRenderer");
    const visibility = vi.fn();
    registry.setVisibilityListener(visibility);
    try {
      registry.disposeAll();
      expect(registry.liveCount).toBe(0);
      expect(renderers.disposedIds).toHaveLength(renderers.createdCount());
      expect(visibility).toHaveBeenCalledTimes(entries.length);
      expect(vi.getTimerCount()).toBe(0);
      expect(checks.mock.calls.length).toBe(0);
    } finally {
      checks.mockRestore();
    }
  });

  it("disposeAll과 렌더러 끄기는 회수 타이머를 남기지 않는다", () => {
    const { registry } = budgetRegistry();
    for (const id of ["a", "b"]) {
      const entry = registry.acquire(id);
      entry.mount(makeParent());
      entry.unmount();
    }
    expect(vi.getTimerCount()).toBe(1);
    registry.setRendererEnabled(false);
    expect(registry.liveRendererCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    registry.setRendererEnabled(true);
    const c = registry.acquire("c");
    c.mount(makeParent());
    c.unmount();
    expect(vi.getTimerCount()).toBe(1);
    registry.disposeAll();
    expect(vi.getTimerCount()).toBe(0);
  });
});
