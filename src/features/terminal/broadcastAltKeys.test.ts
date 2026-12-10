/**
 * 동기 입력: Alt(Option을 Meta로 쓸 때, Windows·Linux 기본)와 함께 누른 `]`·`_`·`^`·`P`·`X`는
 * `ESC` + 글자 두 바이트다. 보고의 시작 바이트와 같아 예전에는 보고로 걸러져 다른 pane에 가지
 * 않았다(예: 셸의 Alt+_ 마지막 인수 넣기). 실제 보고는 시작 바이트 뒤에 본문이 있다.
 */

import { expect, it } from "vitest";
import { isTerminalReport } from "./broadcast";

it.each([
  ["Alt+]", "\x1b]"],
  ["Alt+_", "\x1b_"],
  ["Alt+^", "\x1b^"],
  ["Alt+Shift+P", "\x1bP"],
  ["Alt+Shift+X", "\x1bX"],
])("%s는 다른 pane에도 보낸다", (_label, data) => {
  expect(isTerminalReport(data)).toBe(false);
});

it("본문이 있는 OSC·DCS 응답은 계속 거른다", () => {
  expect(isTerminalReport("\x1b]11;rgb:1e1e/1f1f/2424\x07")).toBe(true);
  expect(isTerminalReport("\x1bP1$r0m\x1b\\")).toBe(true);
});
