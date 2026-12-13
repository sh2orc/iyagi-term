/**
 * registerTerminalReporting: 동적 제목(OSC 0/2) 보고 — 값이 있는 제목은
 * onTitle로, 빈 제목(프로그램이 화면을 떠난 신호)은 onTitleCleared로 간다.
 */

import { describe, expect, it } from "vitest";
import { registerTerminalReporting } from "./xtermSetup";

function fakeTerminal() {
  const handlers = new Map<number, (data: string) => boolean>();
  return {
    terminal: {
      parser: {
        registerOscHandler(code: number, handler: (data: string) => boolean): void {
          handlers.set(code, handler);
        },
      },
    },
    send(code: number, data: string): boolean | undefined {
      return handlers.get(code)?.(data);
    },
  };
}

describe("registerTerminalReporting — 동적 제목", () => {
  it("제목이 있으면 onTitle, 빈 제목이면 onTitleCleared", () => {
    const { terminal, send } = fakeTerminal();
    const titles: string[] = [];
    let cleared = 0;
    registerTerminalReporting(terminal, {
      onTitle: (title) => titles.push(title),
      onTitleCleared: () => {
        cleared += 1;
      },
    });
    expect(send(0, "Working | iyagi-term | MCode")).toBe(true); // 기본 동작 없음 — 삼킨다
    expect(send(2, "  정리된 제목 \x07")).toBe(true);
    expect(send(0, "")).toBe(true);
    expect(send(2, "   ")).toBe(true);
    expect(titles).toEqual(["Working | iyagi-term | MCode", "정리된 제목"]);
    expect(cleared).toBe(2);
  });

  it("처리기가 없어도 빈 제목에서 예외가 나지 않는다", () => {
    const { terminal, send } = fakeTerminal();
    registerTerminalReporting(terminal, {});
    expect(() => send(0, "")).not.toThrow();
    expect(() => send(0, "제목")).not.toThrow();
  });

  it("parser가 없는 터미널은 조용히 건너뛴다", () => {
    expect(() => registerTerminalReporting({}, { onTitle: () => undefined })).not.toThrow();
  });
});
