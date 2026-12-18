/**
 * 탭 전환 시각 효과의 순수 부분(방향 판정).
 *
 * 구조상 이전 탭은 즉시 언마운트되므로(Workbench는 활성 탭만 그린다) 두 탭을
 * 겹쳐 크로스페이드할 수 없다. 그래서 들어오는 탭만 진행 방향에서 살짝 슬라이드
 * +페이드로 나타낸다. 이 파일은 "어느 방향인가"만 정하고(탭 인덱스 변화), 실제
 * 애니메이션은 workbench.css의 keyframes가, 재시작은 Workbench의 효과가 맡는다.
 */

export type TabSwitchDirection = "next" | "prev";

/** 전환 애니메이션 길이(ms). CSS와 맞춘다(빠릿한 확인 신호, 스와이프 방향 일치). */
export const TAB_SWITCH_DURATION_MS = 150;

/**
 * 탭 인덱스 변화 → 슬라이드 방향.
 *
 * - 오른쪽(더 큰 인덱스)으로 가면 `"next"`(오른쪽에서 들어옴),
 * - 왼쪽이면 `"prev"`,
 * - 같거나 첫 렌더(prevIndex === null)이거나 대상을 못 찾으면(nextIndex < 0) null.
 *   null이면 애니메이션을 걸지 않는다 — 첫 화면에서 번쩍이지 않게.
 */
export function tabSwitchDirection(
  prevIndex: number | null,
  nextIndex: number,
): TabSwitchDirection | null {
  if (prevIndex === null || nextIndex < 0 || nextIndex === prevIndex) return null;
  return nextIndex > prevIndex ? "next" : "prev";
}

/** 이전 탭이 닫혀 인덱스가 당겨져도, 닫기 전 순서로 이웃 방향을 판정한다. */
export function tabSwitchDirectionForOrder(
  previous: { activeId: string; ids: readonly string[] } | null,
  activeId: string | null,
  ids: readonly string[],
): TabSwitchDirection | null {
  if (!previous || !activeId || previous.activeId === activeId) return null;
  const before = previous.ids.indexOf(previous.activeId);
  const nextBefore = previous.ids.indexOf(activeId);
  if (before < 0 || !ids.includes(activeId)) return null;
  if (nextBefore >= 0) return tabSwitchDirection(before, nextBefore);
  const beforeNow = ids.indexOf(previous.activeId);
  // 프로젝트 재그룹핑 등으로 두 탭이 어느 목록에도 함께 없으면 방향을 비교할 수 없다.
  if (beforeNow < 0) return null;
  return tabSwitchDirection(beforeNow, ids.indexOf(activeId));
}
