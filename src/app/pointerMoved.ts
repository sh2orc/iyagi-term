// WebKit은 목록이 스크롤되면 움직이지 않은 포인터에도 mousemove를 보낸다. 그대로 따르면 키보드로 고른 항목이
// 포인터 밑의 항목으로 바뀐다. 캡처 단계에서 먼저 기록해 각 처리기가 실제로 움직였는지 물을 수 있게 한다.
let x = -1;
let y = -1;
let moved = false;
if (typeof window !== "undefined") {
  window.addEventListener("mousemove", event => {
    moved = event.clientX !== x || event.clientY !== y;
    x = event.clientX;
    y = event.clientY;
  }, true);
}

/** 지금 처리 중인 mousemove에서 포인터가 실제로 움직였는가. */
export const pointerMoved = (): boolean => moved;
