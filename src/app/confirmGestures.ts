/**
 * 확인창을 연 입력이 그대로 그 안의 단추까지 누르지 않게 하는 두 규칙 — 확인창의 뿌리에 단다.
 * 창 닫기·종료 확인은 열리자마자 앞선 입력의 나머지를 받았다:
 * - 길게 누른 Enter의 반복이 초점을 받은 취소를 눌러 확인창이 사라지고, 남은 반복은 터미널에 Enter로 들어갔다.
 * - 팔레트의 줄을 더블클릭하면 둘째 누름이 그 자리에 열린 "터미널도 종료"에 닿아 확인 없이 종료했다.
 * - 터치로 그 줄을 두 번 두드려도 같다. 터치의 누름 횟수는 믿을 수 없어(WebKit은 둘째 두드림도 1, Chromium도 0.3초쯤 지나면 1) 시각으로 거른다.
 * 새로 누른 Enter와 첫 클릭, 확인창이 열리고 0.5초 뒤의 두드림은 그대로 받는다.
 */

import type { KeyboardEvent, MouseEvent } from "react";

// 이번 클릭을 만든 누름과 그 앞의 누름 — WebKit의 클릭은 터치인지 알리지 않아 pointerdown에서 읽는다.
let previous: PointerEvent | null = null;
let latest: PointerEvent | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", (event) => { previous = latest; latest = event; }, true);
}

/** 0.5초 안에 이어진 두드림이면 앞서 두드린 곳과, 그곳이 같은 자리인지. 아니면 null. */
function earlierTap(): { target: EventTarget | null; near: boolean } | null {
  if (latest?.pointerType !== "touch" || previous === null || latest.timeStamp - previous.timeStamp >= 500) return null;
  // 32px: 손가락이 흔들리는 폭보다 넓고, 목록의 줄 간격(51px)보다 좁다.
  return { target: previous.target, near: Math.hypot(latest.clientX - previous.clientX, latest.clientY - previous.clientY) < 32 };
}

/**
 * 0.5초 안에 이어진 두드림인지 본다.
 * - 확인창에 달면 밖을 누른 것의 연속만 거른다. 확인창 안에서 이어 누른 것은 의도한 조작이다.
 * - 단추에 달면 같은 단추나 같은 자리를 이어 두드린 것만 거른다. 누르면 그 자리가 반대 조작이나 옆 줄의 단추로 바뀐다.
 */
function carriedTap(target: Element): boolean {
  const tap = earlierTap();
  if (!tap) return false;
  const inside = tap.target instanceof Node && target.contains(tap.target);
  return target instanceof HTMLButtonElement ? inside || tap.near : !inside;
}

/** 같은 자리를 이어 누른 것인지(더블클릭의 둘째 누름, 0.5초 안의 두드림) — 누른 자리에 창 대신 배경이 드러난 경우에 쓴다. */
export function isRepeatedPress(event: MouseEvent): boolean {
  return event.detail >= 2 || !!earlierTap()?.near;
}

export function ignoreHeldEnter(event: KeyboardEvent): void {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}

/** `onClickCapture`에 단다 — 단추의 onClick보다 먼저 본다. */
export function ignoreSecondClick(event: MouseEvent): void {
  // 누름 횟수 0은 키보드와 보조 기술의 누름이다.
  const tap = event.detail > 0 && carriedTap(event.currentTarget);
  if (event.detail < 2 && !tap) return;
  // 걸러진 두드림은 잊는다 — 0.5초는 확인창을 연 두드림부터 잰다(세 번 연달아 두드려도 같다).
  if (tap) latest = previous;
  // 체크박스는 전파를 끊어도 스스로 바뀌므로 기본 동작도 막는다.
  event.preventDefault();
  event.stopPropagation();
}
