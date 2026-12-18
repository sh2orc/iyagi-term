import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { clearTerminalHistory } from "./terminalClear";

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

describe("clearTerminalHistory with xterm", () => {
  it("커서가 첫 줄로 돌아와도 프롬프트만 남기고 아래 출력을 지운다", async () => {
    const terminal = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
    try {
      await write(terminal, "prompt> \r\nold output\x1b[5;1Hlast row\x1b[1;9H");
      const buffer = terminal.buffer.active;
      const lines = () => Array.from({ length: terminal.rows }, (_, i) => buffer.getLine(i)?.translateToString(true));
      expect(buffer.baseY).toBe(0);
      expect(buffer.cursorY).toBe(0);
      expect(lines()).toEqual(["prompt> ", "old output", "", "", "last row"]);

      clearTerminalHistory(terminal);
      expect(lines()).toEqual(["prompt> ", "", "", "", ""]);
      expect(buffer.cursorX).toBe(8);
      await write(terminal, "echo");
      expect(lines()[0]).toBe("prompt> echo");
    } finally {
      terminal.dispose();
    }
  });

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
