import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Floor } from "./Floor";
import type { Seat } from "./Desk";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const seat = (id: string, parents: string[], running = false): Seat => ({
  id, title: id, subtitle: "", status: "", parents,
  tone: running ? "running" : "finished", typing: running, done: !running,
});

async function idleWires(seats: Seat[]) {
  await act(async () => root.render(<Floor mission seats={seats} current="build" select={() => {}} />));
  return [...host.querySelectorAll(".office-wires > path")].map(path => path.hasAttribute("data-idle"));
}

// 끝난 미션의 의존 연결선이 무한 linear 애니메이션으로 매 프레임 다시 그려졌다.
// happy-dom은 CSS 애니메이션을 계산하지 않으므로 속성과 그 속성을 멈추는 규칙을 함께 확인한다.
it("완료된 미션의 연결선은 멈추고, 실행 중인 좌석에 닿은 연결선은 계속 움직인다", async () => {
  // vitest는 CSS 가져오기를 빈 문자열로 바꾸므로 파일을 저장소 루트(npm 실행 위치) 기준으로 직접 읽는다.
  expect(readFileSync("src/app/office/office.css", "utf8")).toMatch(/\.office-wires > path\[data-idle\] \{ animation: none; \}/);
  expect(await idleWires([seat("plan", []), seat("build", ["plan"]), seat("verify", ["build"])])).toEqual([true, true]);
  // plan → build(실행 중), build(실행 중) → verify
  expect(await idleWires([seat("plan", []), seat("build", ["plan"], true), seat("verify", ["build"])])).toEqual([false, false]);
  // 선택한 build는 끝났고 verify만 실행 중: verify에 닿은 선만 움직인다.
  expect(await idleWires([seat("plan", []), seat("build", ["plan"]), seat("verify", ["build"], true)])).toEqual([true, false]);
});
