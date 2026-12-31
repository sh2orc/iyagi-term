/**
 * 접힌 규칙 카드를 저절로 펼칠 때, 보이는 영역보다 위에 있는 카드가 늘어난 만큼 보고 있던 항목이 밀리지 않게 한다.
 * 펼치기 전에 부르고, 돌려받은 함수를 펼친 화면이 그려진 직후(레이아웃 효과)에 부른다.
 *
 * Chromium은 스크롤 앵커링으로 스스로 맞추지만 앱이 쓰는 macOS의 WKWebView(26.6)는 overflow-anchor를 지원하지 않는다.
 * 카드의 아래 끝이 그 사이 얼마나 내려갔는지만 되돌리므로, 브라우저가 이미 맞춘 엔진에서는 아무것도 하지 않는다.
 */
export function holdViewBelow(cards: Iterable<HTMLElement | null>): (() => void) | null {
  let held: { card: HTMLElement; view: HTMLElement; bottom: number } | null = null;
  for (const card of cards) {
    const column = card?.closest<HTMLElement>(".automation-side");
    if (!card || !column || !card.classList.contains("collapsed")) continue;
    const body = column.closest<HTMLElement>(".automation-body");
    // 한 열로 쌓이면 기둥이 아니라 바깥 본문이 스크롤한다(VirtualizedRuleList와 같은 판정).
    const view = body && getComputedStyle(column).overflowY === "visible" ? body : column;
    const bottom = card.getBoundingClientRect().bottom;
    // 일부라도 보이는 카드는 그 자리에서 펼쳐진다. 완전히 위에 있는 카드 중 화면에 가장 가까운 것이 위쪽 전체의 기준이다.
    if (bottom <= view.getBoundingClientRect().top && (!held || bottom > held.bottom)) held = { card, view, bottom };
  }
  if (!held) return null;
  const { card, view, bottom } = held;
  return () => {
    const moved = card.getBoundingClientRect().bottom - bottom;
    if (card.isConnected && Math.abs(moved) >= 1) view.scrollTop += moved;
  };
}
