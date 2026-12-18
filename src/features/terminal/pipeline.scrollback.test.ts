import type { Terminal } from "@xterm/xterm";
import { expect, it, vi } from "vitest";
import { usePreferences } from "../../store/preferences";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline } from "./pipeline";
import { createDefaultTerminalFactory } from "./xtermSetup";

it("연속 출력으로 스크롤백이 여러 번 차도 최신 줄만 남고 후속 출력까지 따라간다", async () => {
  const factory = createDefaultTerminalFactory();
  await factory.prepare?.();
  const scrollback = 100;
  const prefs = usePreferences.getState();
  vi.spyOn(usePreferences, "getState").mockReturnValueOnce({ ...prefs, scrollbackLines: scrollback });
  const terminal = factory() as unknown as Terminal;
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({ client, terminal, sessionId: "session", viewId: "view", outputCoalesceMs: 0 });
  const encoder = new TextEncoder();
  let seq = 0;
  // 프레임 수나 경과 시간 대신 마지막 레코드의 xterm 쓰기 완료를 기다린다.
  const append = (chunks: string[]) => new Promise<void>(resolve => {
    const last = seq + chunks.length;
    const subscription = terminal.onWriteParsed(() => {
      if (pipeline.ackedThrough !== last) return;
      subscription.dispose();
      resolve();
    });
    for (const chunk of chunks) {
      const bytes = encoder.encode(chunk);
      pipeline.handleOutput({
        session_id: "session", epoch: "epoch", seq: String(++seq), kind: "output",
        data_b64: bytesToBase64(bytes), raw_len: bytes.length,
      });
    }
  });

  try {
    await pipeline.attach();
    const buffer = terminal.buffer.active;
    const capacity = terminal.rows + scrollback;
    const line = (n: number) => "출력 " + n;
    for (let batch = 0; batch < 3; batch++) {
      const lines = Array.from({ length: capacity }, (_, i) => line(batch * capacity + i));
      await append(lines.map(text => text + "\r\n"));
      // 마지막 줄바꿈이 만든 빈 커서 행도 화면 한 줄을 차지한다.
      expect(buffer.length).toBe(capacity);
      expect(buffer.baseY).toBe(scrollback);
      expect(buffer.viewportY).toBe(buffer.baseY);
      expect(Array.from({ length: capacity }, (_, i) => buffer.getLine(i)?.translateToString(true)))
        .toEqual([...lines.slice(1), ""]);
    }
    terminal.scrollToTop();
    expect(buffer.viewportY).toBe(0);
    terminal.scrollToBottom();
    await append(["\x1b[32m완료\x1b[0m\r\n", "다음 입력>"]);
    expect(buffer.length).toBe(capacity);
    expect(buffer.viewportY).toBe(scrollback);
    expect(buffer.getLine(capacity - 2)?.translateToString(true)).toBe("완료");
    expect(buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true)).toBe("다음 입력>");
  } finally {
    pipeline.dispose();
    terminal.dispose();
    vi.restoreAllMocks();
  }
});
