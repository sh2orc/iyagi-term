import { expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { createDefaultTerminalFactory, setOsc52Enabled } from "./xtermSetup";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("@xterm/xterm", async (original) => {
  loaded();
  return original();
});

it("loads xterm only on first demand and shares the pending import across factories", async () => {
  const first = createDefaultTerminalFactory();
  const second = createDefaultTerminalFactory();
  expect(loaded).not.toHaveBeenCalled();
  const pending = first.prepare?.();
  expect(pending).toBeInstanceOf(Promise);
  expect(second.prepare?.()).toBe(pending);
  await pending;
  expect(loaded).toHaveBeenCalledTimes(1);
  expect(first.prepare?.()).toBeUndefined();
});

it("OSC 52는 한글도 64 KiB까지만 복사하고 초과하면 기존 클립보드를 보존한다", async () => {
  const factory = createDefaultTerminalFactory();
  await factory.prepare?.();
  const terminal = factory();
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const send = (text: string) => new Promise<void>(resolve => {
    const encoded = bytesToBase64(new TextEncoder().encode(text));
    terminal.write("\x1b]52;c;" + encoded + "\x07", resolve);
  });
  try {
    setOsc52Enabled(true);
    const limit = "한".repeat(21845) + "a"; // 21,845 × 3 + 1 = 65,536 bytes
    await send(limit);
    expect(writeText).toHaveBeenCalledWith(limit);
    await send(limit + "b");
    expect(writeText).toHaveBeenCalledTimes(1);
  } finally {
    setOsc52Enabled(false);
    vi.unstubAllGlobals();
    terminal.dispose();
  }
});
