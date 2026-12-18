/**
 * mcode 상태줄 파서: 화면에 그려진 그대로만 읽고, 배너·대화 본문의 `✦`나
 * 청크 경계로 잘린 값은 확정하지 않는다.
 */

import { describe, expect, it, vi } from "vitest";
import { parseMcodeProgramStatus, parseMcodeStatusLine, reportsMcodeStatusProtocol, sameMcodeStatus } from "./mcodeStatus";

const ACCENT = "\x1b[38;2;137;180;250m";
const MUTED = "\x1b[38;2;108;112;134m";
const RESET = "\x1b[0m";

const muted = (text: string): string => `${MUTED}${text}${RESET}`;
const accent = (text: string): string => `${ACCENT}${text}${RESET}`;

/** 모델 세그먼트 `✦ M4 · Effort max` — 색 자리까지 번들(`gh`)이 그리는 그대로. */
function modelSegment(name: string, ...rest: string[]): string {
  return `${accent("✦")} ${accent(name)}${rest.map((part) => muted(" · ") + muted(part)).join("")}`;
}

/** 상태줄: 세그먼트를 ` │ `로 잇는다. */
function statusLine(...segments: string[]): string {
  return segments.join(muted(" │ "));
}

describe("parseMcodeStatusLine — 상태줄 형태", () => {
  it("대량 색상 로그 뒤의 상태줄을 읽을 때 앞선 로그까지 ANSI 변환하지 않는다", () => {
    const log = "\x1b[32mPASS\x1b[0m src/components/Widget.test.tsx (8 tests) 12ms\r\n".repeat(1024);
    const line = statusLine(muted("main"), modelSegment("M4", "Effort max"));
    const replace = vi.spyOn(String.prototype, "replace");
    try {
      const status = parseMcodeStatusLine(log + line);
      const longest = Math.max(...replace.mock.contexts.map(value => String(value).length));
      expect(status).toEqual({ model: "M4", effort: "max" });
      expect(longest).toBeLessThanOrEqual(line.length + 1);
    } finally {
      replace.mockRestore();
    }
  });

  it("앞선 줄의 색상과 여러 줄에 걸친 OSC 안의 가짜 상태줄을 구별한다", () => {
    const log = accent("PASS").repeat(1024) + "\r\n";
    expect(parseMcodeStatusLine(log + "│ ✦ example │")).toBeNull();
    const line = statusLine(muted("main"), modelSegment("M4", "Effort max"));
    expect(parseMcodeStatusLine(log + line + "\r\n\x1b]0;title\n│ ✦ fake │\x07"))
      .toEqual({ model: "M4", effort: "max" });
  });

  it("전체 형태에서 모델과 effort를 읽는다", () => {
    const raw = statusLine(muted("main"), muted("Auto"), modelSegment("M4", "Effort max"), muted("Context 60% left"));
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "max" });
  });

  it("compact 형태(Eff)도 같은 값으로 읽는다", () => {
    const raw = statusLine(muted("Auto"), modelSegment("M4", "Eff max"), muted("Ctx 60%"));
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "max" });
  });

  it("minimal 형태는 색 묶음 구분자가 하나라도 붙어 있으면 모델로 읽는다", () => {
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("M4"), muted("Ctx 60%")))).toEqual({
      model: "M4",
      effort: null,
    });
    // 좁은 창에서 뒤 세그먼트가 빠진 경우 — 앞 구분자만으로 충분하다.
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("M4")))).toEqual({
      model: "M4",
      effort: null,
    });
    // 구분자가 하나도 없으면 상태줄로 볼 근거가 없다.
    expect(parseMcodeStatusLine(`\x1b[24;1H${modelSegment("M4")}\x1b[K`)).toBeNull();
  });

  it("색이 없으면 앞뒤 양쪽에 구분자가 있어야 한다", () => {
    expect(parseMcodeStatusLine("Auto │ ✦ M4 │ Ctx 60%")).toEqual({ model: "M4", effort: null });
    expect(parseMcodeStatusLine("Auto │ ✦ M4")).toBeNull();
    expect(parseMcodeStatusLine("│ ✦ foo")).toBeNull();
  });

  it("thinking·advisor가 붙은 형태는 effort 없이 모델만 읽는다", () => {
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("M4", "Thinking On"), muted("Ctx 60%")))).toEqual({
      model: "M4",
      effort: null,
    });
    expect(parseMcodeStatusLine(statusLine(modelSegment("M4", "Effort high", "adv GPT"), muted("Ctx 60%")))).toEqual({
      model: "M4",
      effort: "high",
    });
  });

  it("모델이 없으면 `no model`을 모델 없음으로 읽는다", () => {
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("no model", "Effort high")))).toEqual({
      model: null,
      effort: "high",
    });
    // effort가 없는 minimal 형태도 "모델 없음"으로 확정한다 — 이전에 읽은 모델이 남지 않게.
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("no model"), muted("Ctx 60%")))).toEqual({
      model: null,
      effort: null,
    });
  });

  it("색 단계가 달라도(256색·8비트 CSI) 같은 값으로 읽는다", () => {
    const basic = `\x1b[36m✦\x1b[0m \x1b[36mM4\x1b[0m\x1b[90m · \x1b[0m\x1b[90mEffort high\x1b[0m\x1b[90m │ \x1b[0m\x1b[90mCtx 60%\x1b[0m`;
    expect(parseMcodeStatusLine(basic)).toEqual({ model: "M4", effort: "high" });
    const eightBit = `\u009b38;5;75m✦\u009b0m \u009b38;5;75mM4\u009b0m\u009b38;5;245m · \u009b0m\u009b38;5;245mEffort low\u009b0m\u009b38;5;245m │ \u009b0m\u009b38;5;245mCtx 60%\u009b0m`;
    expect(parseMcodeStatusLine(eightBit)).toEqual({ model: "M4", effort: "low" });
  });

  it("실제 pane 저널에서 관찰한 상태줄 원문을 읽는다", () => {
    // 2026-12-12 이 pane의 저널(.mtj)에서 뽑은 한 줄 — 앞뒤 세그먼트와 프레임 끝 이스케이프까지 그대로.
    const raw =
      "192;255m\u25c7\x1b[39m \x1b[38;2;173;173;173mmcode AI \x1b[0m\u2026\x1b[0m\x1b[39m" +
      "\x1b[38;2;102;102;102m \u2502 \x1b[39m\x1b[38;2;104;192;255m\u2387\x1b[39m \x1b[38;2;173;173;173mmain\x1b[39m" +
      "\x1b[38;2;102;102;102m \u2502 \x1b[39m\x1b[1m\x1b[38;2;104;192;255mAuto\x1b[39m\x1b[22m" +
      "\x1b[38;2;102;102;102m \u2502 \x1b[39m\x1b[38;2;104;192;255m\u2726\x1b[39m \x1b[38;2;104;192;255mM4\x1b[39m" +
      "\x1b[38;2;102;102;102m \u00b7 \x1b[39m\x1b[38;2;173;173;173mEffort max\x1b[39m" +
      "\x1b[38;2;102;102;102m \u2502 \x1b[39m\x1b[38;2;173;173;173mContext 59% left\x1b[39m\x1b[0m" +
      "\x1b]8;;\x07\x1b[3A\x1b[6G\x1b[?25l\x1b[?7h\x1b[?2026l";
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "max" });
  });

  it("여러 프레임이 섞이면 마지막 값을 읽는다", () => {
    const frame = (name: string, effort: string): string =>
      statusLine(muted("Auto"), modelSegment(name, `Effort ${effort}`), muted("Ctx 60%"));
    const raw = `${frame("M4", "low")}\r\n${frame("M5", "max")}\r\n`;
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M5", effort: "max" });
  });
});

describe("parseMcodeStatusLine — 상태줄이 아닌 것", () => {
  it("`✦`가 없으면 아무것도 읽지 않는다", () => {
    expect(parseMcodeStatusLine("main Auto Context 60% left")).toBeNull();
  });

  it("업데이트 알림 배너를 모델로 읽지 않는다", () => {
    const banner = ` \x1b[1m${ACCENT}✦ A new version of MCode is available${RESET} ${MUTED}— update for the latest improvements${RESET}\r\n`;
    expect(parseMcodeStatusLine(banner)).toBeNull();
    expect(parseMcodeStatusLine(` \x1b[1m${ACCENT}✦ MCode 0.8.9 is available${RESET}\r\n`)).toBeNull();
  });

  it("대화 본문의 `✦`(글머리 기호)를 모델로 읽지 않는다", () => {
    expect(parseMcodeStatusLine("  ✦ item one\r\n  ✦ item two\r\n")).toBeNull();
  });

  it("구분자·보고가 없는 출력은 ANSI 정규화와 상태 보고 스캔을 건드리지 않는다", () => {
    const replace = vi.spyOn(String.prototype, "replace");
    const matchAll = vi.spyOn(String.prototype, "matchAll");
    try {
      const raw = `${ACCENT}✦ ordinary output${RESET}\r\n`.repeat(100);
      expect(parseMcodeStatusLine(raw)).toBeNull();
      expect(parseMcodeProgramStatus(raw)).toBeNull();
      expect(replace).not.toHaveBeenCalled();
      expect(matchAll).not.toHaveBeenCalled();
    } finally {
      replace.mockRestore();
      matchAll.mockRestore();
    }
  });

  it("본문 속 `│`(표 한 칸)는 색 묶음이 아니라서 구분자로 보지 않는다", () => {
    // 실제 저널에 있던 본문: 글자 뒤에 `│`가 이어 붙어 있다.
    const prose = `${MUTED}    where \`│\` precedes (e.g. inside a table row \`│ ✦ foo${RESET}\r\n`;
    expect(parseMcodeStatusLine(prose)).toBeNull();
    // 앞뒤 모두 `│`로 둘러싸여도 색 묶음이 아니면 상태줄이 아니다.
    expect(parseMcodeStatusLine(`${MUTED}    │ ✦ foo │${RESET}\r\n`)).toBeNull();
  });

  it("한 색 묶음 안의 `│`(본문)는 구분자가 아니다 — 앞뒤가 모두 색 이스케이프여야 한다", () => {
    const row = `${MUTED}Auto │ ✦ M4 │ Ctx 60%${RESET}\r\n`;
    expect(parseMcodeStatusLine(row)).toBeNull();
    expect(parseMcodeStatusLine(row, { trusted: true })).toBeNull();
    // 같은 글자라도 구분자가 자기 색 묶음이면 상태줄이다.
    expect(parseMcodeStatusLine(statusLine(muted("Auto"), modelSegment("M4"), muted("Ctx 60%")))).toEqual({
      model: "M4",
      effort: null,
    });
  });

  it("상태줄을 인용한 본문을 모델로 읽지 않는다", () => {
    const quoted = `${MUTED}  The slice after \`✦\` = \` M4 · Effort max\`${RESET}\r\n`;
    expect(parseMcodeStatusLine(quoted)).toBeNull();
    // mcode로 확인된 pane에서도, 글자 뒤에 붙은 인용은 한 줄 전체가 아니므로 읽지 않는다.
    expect(parseMcodeStatusLine(quoted, { trusted: true })).toBeNull();
  });

  it("effort에 이스케이프 잔여물이 섞이면 읽지 않는다", () => {
    const raw = `${accent("✦")} ${accent("M4")}${muted(" · ")}${MUTED}Effort ma[38;2;1${RESET}`;
    expect(parseMcodeStatusLine(raw)).toBeNull();
  });
});

describe("parseMcodeStatusLine — mcode로 확인된 pane", () => {
  it("세그먼트가 하나도 없는 상태줄도 한 줄 전체면 읽는다", () => {
    const alone = `\x1b[24;1H${modelSegment("M4", "Effort max")}\x1b[K`;
    expect(parseMcodeStatusLine(alone)).toBeNull();
    expect(parseMcodeStatusLine(alone, { trusted: true })).toEqual({ model: "M4", effort: "max" });
  });

  it("신뢰해도 minimal 형태는 구분자가 없으면 읽지 않는다(글머리 기호 오탐 방지)", () => {
    expect(parseMcodeStatusLine(`\x1b[24;1H${modelSegment("M4")}\x1b[K`, { trusted: true })).toBeNull();
  });
});

describe("parseMcodeStatusLine — 청크 경계", () => {
  it("effort가 잘린 청크는 확정하지 않고, 이어 붙으면 읽는다", () => {
    const raw = statusLine(muted("main"), muted("Auto"), modelSegment("M4", "Effort max"), muted("Context 60% left"));
    const at = raw.indexOf("Effort ma") + "Effort ma".length;
    expect(parseMcodeStatusLine(raw.slice(0, at))).toBeNull();
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "max" });
  });

  it("색 이스케이프가 쪼개진 청크도 이어 붙으면 읽는다", () => {
    const raw = statusLine(muted("Auto"), modelSegment("M4", "Effort high"), muted("Ctx 60%"));
    const at = raw.indexOf(`${ACCENT}M4`) + ACCENT.length - 2;
    expect(parseMcodeStatusLine(raw.slice(0, at))).toBeNull();
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "high" });
  });

  it("OSC(상태 보고·제목)는 상태줄을 끊지 않는다", () => {
    const raw = `\x1b]7501;state=working:app=mcode\x1b\\${statusLine(muted("Auto"), modelSegment("M4", "Effort max"))}]2;Working | iyagi-term (mvs_d89f) | MCode\x07`;
    expect(parseMcodeStatusLine(raw)).toEqual({ model: "M4", effort: "max" });
  });
});

describe("reportsMcodeStatusProtocol", () => {
  it("mcode의 상태 보고(OSC 7501, app=mcode)를 알아본다", () => {
    expect(reportsMcodeStatusProtocol("\x1b]7501;state=working:app=mcode\x1b\\")).toBe(true);
    expect(reportsMcodeStatusProtocol("앞뒤 글자 \x1b]7501;state=done:app=mcode\x1b\\ 뒤")).toBe(true);
  });

  it("다른 프로그램의 OSC나 일반 출력은 아니다", () => {
    expect(reportsMcodeStatusProtocol("\x1b]0;Working | iyagi-term | MCode\x07")).toBe(false);
    expect(reportsMcodeStatusProtocol("\x1b]7501;state=working:app=other\x1b\\")).toBe(false);
    expect(reportsMcodeStatusProtocol("7501;state=working:app=mcode")).toBe(false);
    expect(reportsMcodeStatusProtocol("main Auto Context 60% left")).toBe(false);
  });
});

describe("parseMcodeProgramStatus — 상태 보고", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(0x07);
  const ST = ESC + String.fromCharCode(0x5c);
  const report = (payload: string, end: string = ST): string => `${ESC}]7501;${payload}${end}`;

  it("mcode가 알린 상태와 blocked의 종류를 읽는다", () => {
    expect(parseMcodeProgramStatus(report("state=working:app=mcode"))).toEqual({ state: "working", kind: null });
    expect(parseMcodeProgramStatus(report("state=idle:app=mcode"))).toEqual({ state: "idle", kind: null });
    expect(parseMcodeProgramStatus(report("state=done:app=mcode"))).toEqual({ state: "done", kind: null });
    expect(parseMcodeProgramStatus(report("state=error:app=mcode"))).toEqual({ state: "error", kind: null });
    expect(parseMcodeProgramStatus(report("state=blocked:kind=permission:app=mcode"))).toEqual({ state: "blocked", kind: "permission" });
    expect(parseMcodeProgramStatus(report("state=blocked:kind=question:app=mcode"))).toEqual({ state: "blocked", kind: "question" });
    expect(parseMcodeProgramStatus(report("state=blocked:kind=auth:app=mcode"))).toEqual({ state: "blocked", kind: "auth" });
  });

  it("BEL로 끝난 보고도 읽고, 여러 개면 마지막 것이 현재 상태다", () => {
    expect(parseMcodeProgramStatus(report("state=blocked:kind=question:app=mcode", BEL))).toEqual({ state: "blocked", kind: "question" });
    expect(parseMcodeProgramStatus(report("state=working:app=mcode") + "출력" + report("state=blocked:kind=permission:app=mcode")))
      .toEqual({ state: "blocked", kind: "permission" });
  });

  it("blocked가 아니면 종류를 싣지 않고, 모르는 종류는 null이다", () => {
    expect(parseMcodeProgramStatus(report("state=working:kind=permission:app=mcode"))).toEqual({ state: "working", kind: null });
    expect(parseMcodeProgramStatus(report("state=blocked:app=mcode"))).toEqual({ state: "blocked", kind: null });
    expect(parseMcodeProgramStatus(report("state=blocked:kind=weird:app=mcode"))).toEqual({ state: "blocked", kind: null });
  });

  it("다른 프로그램의 보고·모르는 상태·끝 표시가 없는 잘린 보고는 읽지 않는다", () => {
    expect(parseMcodeProgramStatus(report("state=blocked:kind=permission:app=other"))).toBeNull();
    expect(parseMcodeProgramStatus(report("state=weird:app=mcode"))).toBeNull();
    expect(parseMcodeProgramStatus("plain output ✦ M4")).toBeNull();
    expect(parseMcodeProgramStatus(`${ESC}]7501;state=blocked:kind=permission:app=mcode`)).toBeNull();
  });
});

describe("sameMcodeStatus", () => {
  it("값이 같으면 같고, 하나라도 다르면 다르다", () => {
    expect(sameMcodeStatus({ model: "M4", effort: "max" }, { model: "M4", effort: "max" })).toBe(true);
    expect(sameMcodeStatus({ model: "M4", effort: "max" }, { model: "M4", effort: "high" })).toBe(false);
    expect(sameMcodeStatus({ model: "M4", effort: "max" }, { model: "M5", effort: "max" })).toBe(false);
    expect(sameMcodeStatus(null, undefined)).toBe(true);
    expect(sameMcodeStatus({ model: "M4", effort: null }, null)).toBe(false);
  });
});
