/**
 * 탭 막대 스크롤 수학(04-ui §1 상단 바). 활성 탭이 막대의 보이는 창 밖에
 * 있으면 그 탭을 화면 안으로 들어오게 하는 최소 scrollLeft를 구한다.
 * 보이는 중이면 null — 터치패드로 밀어 둔 위치를 흔들지 않기 위해서다.
 */

/** 탭을 창 가장자리에 딱 붙이지 않고 남겨 두는 여백(px). */
const REVEAL_MARGIN_PX = 6;

/** 막대의 스크롤 상태와 탭의 위치·폭 — DOM 직접 참조 대신 값만 받는다. */
export interface ScrollBox {
  scrollLeft: number;
  clientWidth: number;
}

export interface TabBox {
  offsetLeft: number;
  offsetWidth: number;
}

/**
 * 활성 탭을 보이게 하는 목표 scrollLeft. 이미 보이면 null을 돌려준다.
 * 오른쪽으로 밀려 나갔으면 탭의 오른쪽 끝이 창 안에 들어오게, 왼쪽으로
 * 밀려 나갔으면 왼쪽 끝에 여백을 두고 맞춘다(0 미만은 0으로).
 */
export function revealTabScroll(bar: ScrollBox, tab: TabBox): number | null {
  // 아직 그려지지 않은 막대는 표시할 수 있는 영역이 없다.
  if (bar.clientWidth <= 0) return null;
  const left = tab.offsetLeft;
  const right = left + tab.offsetWidth;
  const viewLeft = bar.scrollLeft;
  const viewRight = viewLeft + bar.clientWidth;
  // 넓은 탭은 양 끝을 동시에 보일 수 없다. 이미 가운데나 오른쪽 끝을
  // 보고 있으면 다음 갱신에서 다시 왼쪽 끝으로 당기지 않는다.
  if (tab.offsetWidth > bar.clientWidth && left < viewLeft && right > viewLeft &&
    right >= viewRight - Math.min(REVEAL_MARGIN_PX, bar.clientWidth)) return null;
  // 탭 전체가 들어갈 때는 반대쪽 끝이 잘려 다시 스크롤되지 않도록 남는 폭만큼만 여백을 둔다.
  const spare = bar.clientWidth - tab.offsetWidth;
  const margin = spare < 0 ? REVEAL_MARGIN_PX : Math.min(REVEAL_MARGIN_PX, spare);
  if (right > viewRight) {
    return right - bar.clientWidth + margin;
  }
  if (left < viewLeft) {
    return Math.max(0, left - margin);
  }
  return null;
}
