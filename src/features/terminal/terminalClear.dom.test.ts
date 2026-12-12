import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { clearTerminalHistory } from "./terminalClear";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

describe("clearTerminalHistory with xterm", () => {
  it("restores the saved cursor row after clearing scrollback in the alternate screen", async () => {
    const terminal = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
    try {
      await write(terminal, `${"line\r\n".repeat(20)}\x1b[2;3H`);
      expect(terminal.buffer.normal.baseY).toBeGreaterThan(0);
      expect(terminal.buffer.normal.cursorY).toBe(1);
      await write(terminal, "\x1b[?1049h");
      expect(terminal.buffer.active.type).toBe("alternate");

      clearTerminalHistory(terminal);
      expect(terminal.buffer.normal.baseY).toBe(0);
      await write(terminal, "\x1b[?1049l");
      expect(terminal.buffer.active.type).toBe("normal");
      expect(terminal.buffer.active.cursorY).toBe(1);
      expect(terminal.buffer.active.cursorX).toBe(2);
    } finally {
      terminal.dispose();
    }
  });
});
