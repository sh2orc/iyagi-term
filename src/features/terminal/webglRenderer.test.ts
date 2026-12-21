import { describe, expect, it, vi } from "vitest";
import { createWebglRenderer } from "./webglRenderer";

vi.mock("../../vendor/xterm-addon-webgl/addon-webgl", () => ({
  WebglAddon: class {
    isContextLost = false;
    dispose = vi.fn();
    clearTextureAtlas = vi.fn();
    refreshGpuState = vi.fn();
    onContextLoss(callback: () => void) { this.notifyLoss = callback; }
    notifyLoss = () => {};
  },
}));

function loadRenderer(lostDuringLoad: boolean) {
  let addon!: {
    isContextLost: boolean;
    dispose: () => void;
    notifyLoss: () => void;
    clearTextureAtlas: () => void;
    refreshGpuState: () => void;
  };
  const terminal = {
    loadAddon(value: typeof addon) {
      addon = value;
      addon.isContextLost = lostDuringLoad;
    },
  } as Parameters<typeof createWebglRenderer>[0];
  const onDead = vi.fn();
  const renderer = createWebglRenderer(terminal, { onDead });
  return { renderer, addon, onDead };
}

describe("WebGL renderer activation", () => {
  it("falls back immediately if the context is already lost before the delayed loss event", () => {
    const { renderer, addon, onDead } = loadRenderer(true);
    expect(renderer).toBeNull();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(onDead).toHaveBeenCalledTimes(1);
    addon.notifyLoss();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it("keeps a healthy renderer until a later loss notification", () => {
    const { renderer, addon, onDead } = loadRenderer(false);
    expect(renderer?.isLost?.()).toBe(false);
    expect(addon.dispose).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
    addon.notifyLoss();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it("redraws a reattached pane without clearing the atlas other panes share", () => {
    const { renderer, addon } = loadRenderer(false);
    renderer?.reattach?.();
    expect(addon.refreshGpuState).toHaveBeenCalledTimes(1);
    expect(addon.clearTextureAtlas).not.toHaveBeenCalled();
    // 잠자기 복귀 같은 복구는 여전히 공유 아틀라스를 다시 굽는다.
    renderer?.refresh?.();
    expect(addon.clearTextureAtlas).toHaveBeenCalledTimes(1);
  });
});
