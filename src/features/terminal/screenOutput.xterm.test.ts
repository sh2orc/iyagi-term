import { Terminal } from "@xterm/xterm";
import { expect, it } from "vitest";
import { screenSignature } from "./screenOutput";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

it("ignores invisible scrollback growth but detects new visible output", async () => {
  const terminal = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
  try {
    const initial = screenSignature(terminal);
    await write(terminal, "\r\n".repeat(8));
    expect(terminal.buffer.active.baseY).toBeGreaterThan(0);
    expect(screenSignature(terminal)).toBe(initial);
    await write(terminal, "done");
    expect(screenSignature(terminal)).not.toBe(initial);
  } finally {
    terminal.dispose();
  }
});
