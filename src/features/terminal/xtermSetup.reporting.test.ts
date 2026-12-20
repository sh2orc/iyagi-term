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

/**
 * xterm의 OscParser처럼 ident별 목록에 처리기를 쌓고 마지막에 건 것부터 실행한다.
 * attach마다 다시 불렀을 때 목록이 자라는지 그대로 관찰한다.
 */
function stackingTerminal() {
  const handlers = new Map<number, ((data: string) => boolean)[]>();
  const registrations: number[] = [];
  return {
    terminal: {
      parser: {
        registerOscHandler(code: number, handler: (data: string) => boolean): void {
          registrations.push(code);
          handlers.set(code, [...(handlers.get(code) ?? []), handler]);
        },
      },
    },
    registrations,
    send(code: number, data: string): boolean {
      const list = handlers.get(code) ?? [];
      for (let index = list.length - 1; index >= 0; index -= 1) {
        if (list[index]!(data)) return true;
      }
      return false;
    },
  };
}

describe("registerTerminalReporting — 같은 view 재부착", () => {
  it("다시 불러도 처리기를 늘리지 않고 최신 대상만 받는다", () => {
    const { terminal, registrations, send } = stackingTerminal();
    const first: string[] = [];
    const second: string[] = [];
    const third: string[] = [];
    const firstCwd: string[] = [];
    const secondCwd: string[] = [];
    registerTerminalReporting(terminal, {
      onTitle: (title) => first.push(title),
      onCwd: (cwd) => firstCwd.push(cwd),
    });
    registerTerminalReporting(terminal, {
      onTitle: (title) => second.push(title),
      onCwd: (cwd) => secondCwd.push(cwd),
    });
    registerTerminalReporting(terminal, { onTitle: (title) => third.push(title) });
    // OSC 0/2/7 처리기는 터미널마다 한 번만 — 재부착이 반복돼도 늘지 않는다.
    expect(registrations).toEqual([0, 2, 7]);
    expect(send(0, "첫 제목")).toBe(true);
    expect(send(2, "  둘째 제목 \x07")).toBe(true);
    expect(send(7, "file:///Users/me/project")).toBe(true);
    expect(first).toEqual([]);
    expect(firstCwd).toEqual([]);
    expect(second).toEqual([]);
    expect(secondCwd).toEqual([]);
    expect(third).toEqual(["첫 제목", "둘째 제목"]);
  });
});
