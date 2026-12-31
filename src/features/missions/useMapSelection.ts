import { useCallback, useLayoutEffect, useRef } from "react";

type Location = { id: string; button: HTMLButtonElement; group: number; index: number };

// Resume a comparison without moving focus or scrolling the surrounding dialog.
export function revealListRow(list: HTMLElement | null, selector: string) {
  const row = list?.querySelector<HTMLElement>(selector);
  if (!list || !row || list.scrollHeight <= list.clientHeight) return;
  const box = list.getBoundingClientRect();
  const item = row.getBoundingClientRect();
  if (item.top < box.top || item.height > box.height) list.scrollTop += item.top - box.top;
  else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom;
}

// Only scroll the tab strip, keeping the inspector and surrounding dialog in place.
export function revealPressedTab(tabs: HTMLElement | null) {
  // 좁은 화면에서는 탭 줄이 아니라 도구 줄 전체를 옆으로 민다.
  const list = tabs && tabs.scrollWidth <= tabs.clientWidth ? tabs.closest<HTMLElement>(".fleet-space-tools") : tabs;
  if (!tabs || !list || list.scrollWidth <= list.clientWidth) return;
  const active = tabs.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
  if (!active) return;
  const item = active.getBoundingClientRect();
  const box = list.getBoundingClientRect();
  if (item.left < box.left) list.scrollLeft += item.left - box.left;
  else if (item.right > box.right) list.scrollLeft += item.right - box.right;
}

// Track the rendered position, including the visible page in cards and 3D rooms.
// A progress update alone must not snap a manually scrolled list back to the selection.
export function useMapSelection(selected?: string, cursor?: string | null) {
  const current = useRef<Location | null>(null);
  const previous = useRef<Location | null>(null);
  const keyboard = useRef<Location | null>(null);
  const previousKeyboard = useRef<Location | null>(null);
  // 그린 순서. 번호가 바뀐 까닭이 재정렬인지, 다른 작업이 들어오거나 나가서 밀린 것인지 가린다.
  const drawn = useRef<string[]>([]);
  const drawnBefore = useRef<string[]>([]);
  const redraw = useRef(false);
  redraw.current = true;
  useLayoutEffect(() => {
    const was = drawnBefore.current;
    const now = drawnBefore.current = drawn.current;
    // 남아 있는 작업들 사이에서 차례가 그대로면 밀렸을 뿐이다. 그때는 읽던 곳을 지키고, 재정렬로 옮겨진 작업만 따라간다.
    const pushed = (from: Location, to: Location) => {
      const inNow = new Set(now), inWas = new Set(was);
      const at = was.filter(id => inNow.has(id)).indexOf(to.id);
      return from.group === to.group && at >= 0 && at === now.filter(id => inWas.has(id)).indexOf(to.id);
    };
    const before = previous.current;
    const next = current.current;
    previous.current = next;
    const last = previousKeyboard.current;
    const target = keyboard.current;
    previousKeyboard.current = target;
    // 실시간 정렬은 같은 버튼을 옮겨도 focus 이벤트를 다시 보내지 않는다.
    // 상세와 다른 작업을 탐색 중이면 실제 초점이 있는 버튼만 따라간다.
    if (target && last?.button === target.button && (last.group !== target.group || last.index !== target.index)
      && target.button === document.activeElement) {
      if (!pushed(last, target)) revealMapSelection(target.button);
      return;
    }
    if (!next || (before?.button === next.button && before.group === next.group && before.index === next.index)) return;
    const { button } = next;
    if (before?.id === next.id && button !== document.activeElement &&
      button.closest(".mission-map-content")?.contains(document.activeElement)) return;
    if (before?.button === button && pushed(before, next)) return;
    revealMapSelection(button);
  });
  return useCallback((id: string, index: number, group = 0) => {
    // 메모된 목록은 다시 그리지 않는다. 그 렌더에서는 직전 순서를 그대로 쓴다.
    if (redraw.current) drawn.current = [];
    redraw.current = false;
    drawn.current.push(id);
    const ref = id === selected ? current : id === cursor ? keyboard : null;
    if (!ref) return;
    return (button: HTMLButtonElement | null) => { ref.current = button && { id, button, index, group }; };
  }, [selected, cursor]);
}

// 상세 패널의 초점과 대화상자 스크롤은 유지하고 선택한 작업이 속한 영역만 움직인다.
export function revealMapSelection(current: HTMLElement) {
  // 그룹의 작업 목록, 그룹 격자, 좁은 화면의 지도 순으로 안쪽부터 가려진 부분만 드러낸다.
  const selector = ".mission-group-tree, .mission-group-clusters, .mission-map-clusters, .fleet-cards, .fleet-spaces, .mission-map-content";
  let grid = current.closest<HTMLElement>(selector);
  while (grid) {
    if (grid.scrollHeight > grid.clientHeight) {
      const box = current.getBoundingClientRect();
      if (box.bottom <= box.top) return;
      const bounds = grid.getBoundingClientRect();
      // On short screens a room can be taller than the viewport. Keep its header visible.
      if (box.top < bounds.top || box.bottom - box.top > bounds.bottom - bounds.top) grid.scrollTop += box.top - bounds.top;
      else if (box.bottom > bounds.bottom) grid.scrollTop += box.bottom - bounds.bottom;
    }
    if (grid.classList.contains("mission-map-content")) break;
    grid = grid.parentElement?.closest<HTMLElement>(selector) ?? null;
  }
}
