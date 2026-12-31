/**
 * "커서까지 지우기"(ED 1, ESC[1J)를 오른쪽 아래 끝에서 받았을 때의 제품 출력 경로. xterm 6.0.0은 그 자리에서
 * 버퍼의 다음 줄을 잘못된 번호로 읽어, 스크롤백이 아직 없는 화면이면 쓰기 도중 예외를 던진다. 그러면 xterm의
 * 쓰기 큐가 그 레코드에 멈춰, 같은 레코드의 나머지와 그 뒤의 출력이 하나도 그려지지 않는다.
 *
 * 터미널은 제품의 공장이 만들고 출력은 실제 pipeline으로 들어간다. 실제 앱은 쓰지 않는다.
 */

import type { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import { SessionPipeline } from "./pipeline";
import { createDefaultTerminalFactory } from "./xtermSetup";

const ESC = "\x1b";
const COLS = 20;
const ROWS = 6;

// xterm은 쓰기를 타이머에서 처리한다: 그 안의 예외는 호출한 쪽으로 오지 않고 프로세스로 올라온다.
let thrown: string[] = [];
const collect = (error: unknown) => { thrown.push(error instanceof Error ? error.message : String(error)); };
const opened: Array<{ terminal: Terminal; pipeline: SessionPipeline }> = [];
beforeEach(() => {
  thrown = [];
  process.on("uncaughtException", collect);
});
afterEach(() => {
  process.off("uncaughtException", collect);
  for (const { terminal, pipeline } of opened.splice(0)) {
    pipeline.dispose();
    terminal.dispose();
  }
});

/** 제품의 터미널에 레코드를 차례로 넣고, 화면에 반영된 레코드 번호와 화면의 줄을 돌려준다. */
async function draw(records: string[]) {
  const factory = createDefaultTerminalFactory();
  await factory.prepare?.();
  const terminal = factory() as unknown as Terminal;
  terminal.resize(COLS, ROWS);
  terminal.reset();
  const client = {
    sessionAttach: async () => ({ epoch: "epoch", replay_from_seq: "1", last_seq: "0", cols: COLS, rows: ROWS }),
    sessionInput: async () => ({ input_id: "input", accepted_bytes: 0 }),
    sessionResize: async () => ({ resize_id: "resize", applied_seq: "0" }),
    sessionAck: vi.fn(),
  };
  const pipeline = new SessionPipeline({
    client: client as never, terminal: terminal as never, sessionId: "session", viewId: "view", outputCoalesceMs: 0,
  });
  opened.push({ terminal, pipeline });
  await pipeline.attach(false, null);
  records.forEach((record, index) => {
    const bytes = new TextEncoder().encode(record);
    pipeline.handleOutput({
      session_id: "session", epoch: "epoch", seq: String(index + 1), kind: "output", data_b64: bytesToBase64(bytes), raw_len: bytes.length,
    });
  });
  // 멈춘 큐는 끝내 따라오지 않는다: 기다림을 짧게 끊고 어디까지 그려졌는지를 본다.
  await vi.waitFor(() => expect(Number(pipeline.ackedThrough)).toBe(records.length), { timeout: 1500, interval: 5 }).catch(() => undefined);
  const buffer = terminal.buffer.active;
  return {
    drawnThrough: Number(pipeline.ackedThrough),
    screen: Array.from({ length: ROWS }, (_, y) => buffer.getLine(buffer.baseY + y)!.translateToString(true)),
    scrollback: Array.from({ length: buffer.baseY }, (_, y) => buffer.getLine(y)!.translateToString(true)),
  };
}

it.each([
  ["마지막 칸에 글자를 쓴 뒤(줄바꿈을 미뤄 둔 커서)", `${ESC}[6;20Hx`, `${ESC}[1J`],
  ["마지막 칸으로 커서만 옮긴 뒤", `${ESC}[6;20H`, `${ESC}[1J`],
  ["보호 칸을 남기는 지우기(ESC[?1J)", `${ESC}[6;20Hx`, `${ESC}[?1J`],
])("스크롤백이 아직 없는 화면의 오른쪽 아래 끝에서 커서까지 지워도 예외 없이 지워지고, 뒤이은 출력이 그려진다: %s", async (_name, toCorner, erase) => {
  const { drawnThrough, screen } = await draw([
    `top\r\nmiddle${toCorner}`,
    // 같은 레코드에서 지우기 뒤에 온 글도 그려져야 한다.
    `${erase}${ESC}[2;1Hsame record`,
    `${ESC}[Hlater`,
  ]);

  expect(thrown).toEqual([]);
  expect(drawnThrough).toBe(3);
  expect(screen).toEqual(["later", "same record", "", "", "", ""]);
});

it("오른쪽 아래 끝이 아니면 커서까지만 지운다 — 커서의 오른쪽과 아래는 남는다", async () => {
  const filled = Array.from({ length: ROWS }, (_, y) => `row${y}-abcdefgh`).join("\r\n");

  const middle = await draw([filled, `${ESC}[3;5H${ESC}[1J`, `${ESC}[Hlater`]);
  expect(thrown).toEqual([]);
  expect(middle.drawnThrough).toBe(3);
  expect(middle.screen).toEqual(["later", "", "     abcdefgh", "row3-abcdefgh", "row4-abcdefgh", "row5-abcdefgh"]);

  // 마지막 줄이어도 줄 끝이 아니면 오른쪽 글자는 남는다.
  const lastRow = await draw([filled, `${ESC}[6;5H${ESC}[1J`, `${ESC}[Hlater`]);
  expect(thrown).toEqual([]);
  expect(lastRow.screen).toEqual(["later", "", "", "", "", "     abcdefgh"]);

  // 줄 끝이어도 마지막 줄이 아니면 아래 줄은 남는다.
  const rowEnd = await draw([filled, `${ESC}[3;20H${ESC}[1J`, `${ESC}[Hlater`]);
  expect(thrown).toEqual([]);
  expect(rowEnd.screen).toEqual(["later", "", "", "row3-abcdefgh", "row4-abcdefgh", "row5-abcdefgh"]);

  // 오른쪽 아래 끝이어도 다른 지우기(커서부터 지우기, ESC[J)는 화면을 남긴다.
  const eraseBelow = await draw([filled, `${ESC}[6;20H${ESC}[J`, `${ESC}[Hlater`]);
  expect(thrown).toEqual([]);
  expect(eraseBelow.screen).toEqual(["laterabcdefgh", "row1-abcdefgh", "row2-abcdefgh", "row3-abcdefgh", "row4-abcdefgh", "row5-abcdefgh"]);
});

it("스크롤백이 있는 화면과 대체 화면의 오른쪽 아래 끝에서도 화면만 지워진다 — 스크롤백은 그대로다", async () => {
  const scrolled = await draw([
    Array.from({ length: 9 }, (_, n) => `line ${n}`).join("\r\n"),
    `${ESC}[6;20Hx${ESC}[1J`,
    `${ESC}[Hlater`,
  ]);
  expect(thrown).toEqual([]);
  expect(scrolled.drawnThrough).toBe(3);
  expect(scrolled.screen).toEqual(["later", "", "", "", "", ""]);
  expect(scrolled.scrollback).toEqual(["line 0", "line 1", "line 2"]);

  const alternate = await draw([`shell${ESC}[?1049h${ESC}[2;1Hpanel${ESC}[6;20Hx`, `${ESC}[1J`, `${ESC}[Hlater`]);
  expect(thrown).toEqual([]);
  expect(alternate.drawnThrough).toBe(3);
  expect(alternate.screen).toEqual(["later", "", "", "", "", ""]);
});
