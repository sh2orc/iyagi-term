import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { bindTerminalAttention, osc777Message, osc9Message } from "./terminalAttention";

describe("알림 시퀀스 문구", () => {
  it("OSC 9는 본문이 문구이고, 숫자로 시작하는 ConEmu 명령(진행률·cwd)과 빈 본문은 알림이 아니다", () => {
    expect(osc9Message("빌드 완료")).toBe("빌드 완료");
    expect(osc9Message("  done\u0007 ")).toBe("done");
    expect(osc9Message("4;1;50")).toBeNull();
    expect(osc9Message("4")).toBeNull();
    expect(osc9Message("9;C:\\work")).toBeNull();
    expect(osc9Message("")).toBeNull();
    expect(osc9Message("2026 release; ready")).toBe("2026 release; ready");
  });

  it("OSC 777은 notify만 — 제목과 본문을 잇고(본문의 ;는 그대로), 빈 쪽은 뺀다", () => {
    expect(osc777Message("notify;Codex;승인이 필요합니다")).toBe("Codex — 승인이 필요합니다");
    expect(osc777Message("notify;tests;3 passed; 0 failed")).toBe("tests — 3 passed; 0 failed");
    expect(osc777Message("notify;;본문만")).toBe("본문만");
    expect(osc777Message("notify;제목만")).toBe("제목만");
    expect(osc777Message("notify;;")).toBeNull();
    expect(osc777Message("preexec")).toBeNull();
  });

  it("긴 제목이 본문을 밀어내지 않고 제어 문자만 있는 부분은 생략한다", () => {
    const message = osc777Message(`notify;${"긴".repeat(220)};승인이 필요합니다`);
    expect(message).toContain(" — 승인이 필요합니다");
    expect(message).toContain("…");
    expect(message!.length).toBeLessThanOrEqual(200);
    expect(osc777Message("notify;\u0007;본문")).toBe("본문");
    expect(osc777Message("notify;\u0007;\u0001")).toBeNull();
  });
});

describe("bindTerminalAttention", () => {
  it("보이지 않는 OSC 777은 소비하지 않고 다음 알림과 다른 OSC 처리를 유지한다", async () => {
    const terminal = new Terminal();
    try {
      const messages: Array<string | null> = [];
      const unhandled: string[] = [];
      terminal.parser.registerOscHandler(777, data => { unhandled.push(data); return true; });
      bindTerminalAttention(terminal, { isLive: () => true, onAttention: message => messages.push(message) });
      const blank = "notify;\u200b; \u200d";
      await new Promise<void>(resolve => terminal.write(
        "\x1b]777;preexec;test\x07" +
        "\x1b]777;" + blank + "\x07" +
        "\x1b]777;notify;\u200b;빌드\u202e 성공\x07" +
        "\x1b]777;notify;개발자 👩‍💻;\u007f완료\x1b\\" +
        "\x1b]9;다음 알림\x07", resolve));
      expect(messages).toEqual(["빌드 성공", "개발자 👩‍💻 — 완료", "다음 알림"]);
      expect(unhandled).toEqual(["preexec;test", blank]);
    } finally {
      terminal.dispose();
    }
  });

  function fakeTerminal() {
    const bells: Array<() => void> = [];
    const osc = new Map<number, Array<(data: string) => boolean>>();
    return {
      onBell: (listener: () => void) => bells.push(listener),
      parser: {
        registerOscHandler: (code: number, handler: (data: string) => boolean) =>
          osc.set(code, [...(osc.get(code) ?? []), handler]),
      },
      bell: () => bells.forEach((listener) => listener()),
      /** xterm처럼 마지막에 건 처리기부터 true가 나올 때까지. */
      osc: (code: number, data: string) => [...(osc.get(code) ?? [])].reverse().some((handler) => handler(data)),
      counts: () => ({ bells: bells.length, osc9: osc.get(9)?.length ?? 0, osc777: osc.get(777)?.length ?? 0 }),
    };
  }

  it("live 출력의 벨·알림만 지금 대상에게 알린다 — 다시 묶어도 처리기는 하나다", () => {
    const terminal = fakeTerminal();
    let live = false;
    const first: Array<string | null> = [];
    bindTerminalAttention(terminal, { isLive: () => live, onAttention: (message) => first.push(message) });
    terminal.bell();
    expect(terminal.osc(9, "재생된 알림")).toBe(true);
    expect(first).toEqual([]);

    live = true;
    terminal.bell();
    terminal.osc(9, "빌드 완료");
    terminal.osc(777, "notify;Codex;끝");
    expect(terminal.osc(9, "4;1;50")).toBe(false);
    expect(terminal.osc(777, "precmd")).toBe(false);
    expect(first).toEqual([null, "빌드 완료", "Codex — 끝"]);

    // 재접속: 같은 터미널에 다시 묶으면 새 대상만 받는다.
    const second: Array<string | null> = [];
    bindTerminalAttention(terminal, { isLive: () => true, onAttention: (message) => second.push(message) });
    terminal.bell();
    expect(second).toEqual([null]);
    expect(first).toHaveLength(3);
    expect(terminal.counts()).toEqual({ bells: 1, osc9: 1, osc777: 1 });
  });

  it("live 알림의 긴 제목 뒤에도 실제 본문을 전달한다", () => {
    const terminal = fakeTerminal();
    const messages: Array<string | null> = [];
    bindTerminalAttention(terminal, { isLive: () => true, onAttention: (message) => messages.push(message) });
    expect(terminal.osc(777, `notify;${"작업".repeat(110)};빌드 실패`)).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(" — 빌드 실패");
    expect(terminal.osc(777, "notify;\u0007;\u0001")).toBe(false);
    expect(messages).toHaveLength(1);
  });

  it("OSC 777 제목과 본문이 합쳐져 상한을 넘을 때만 본문 생략을 표시한다", () => {
    const terminal = fakeTerminal();
    const messages: Array<string | null> = [];
    bindTerminalAttention(terminal, { isLive: () => true, onAttention: message => messages.push(message) });
    const body = "가".repeat(190) + "배포 성공";
    terminal.osc(777, `notify;빌드;${body}`);
    terminal.osc(777, `notify;빌드;${body} 아님`);
    terminal.osc(777, `notify;빌드;${"가".repeat(193)}📦 실패`);
    expect(messages).toEqual([
      `빌드 — ${body}`,
      `빌드 — ${"가".repeat(190)}배포 성…`,
      `빌드 — ${"가".repeat(193)}…`,
    ]);
  });

  it("벨이나 파서가 없는 터미널(테스트 대역)은 건너뛴다", () => {
    expect(() => bindTerminalAttention({}, { isLive: () => true, onAttention: () => undefined })).not.toThrow();
    expect(() => bindTerminalAttention(null, { isLive: () => true, onAttention: () => undefined })).not.toThrow();
  });
});
