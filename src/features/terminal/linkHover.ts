/**
 * 마우스 아래에 있는 링크(터미널별).
 *
 * xterm 링크의 hover/leave가 채우고, 컨텍스트 메뉴는 이 값이 있을 때만
 * "링크 열기·링크 주소 복사"를 보인다 — 오른쪽 클릭 순간 마우스는 그 링크
 * 위에 있으므로 좌표→셀 변환(xterm 비공개 API) 없이 알 수 있다.
 * WeakMap이라 터미널을 버리면 함께 사라진다.
 */

interface HoverTerminal {
  element?: Pick<HTMLElement, "removeAttribute">;
  buffer?: { active: { viewportY: number; type: string } };
  onScroll?(listener: () => void): { dispose(): void };
}

const hovered = new WeakMap<object, { url: string; scroll?: { dispose(): void } }>();

export function setHoveredLink(terminal: HoverTerminal, url: string | null): void {
  hovered.get(terminal)?.scroll?.dispose();
  if (!url) {
    hovered.delete(terminal);
    return;
  }

  // 위로 스크롤해 링크가 화면 아래로 벗어나면 xterm이 leave를 보내지 않을 수 있다.
  const { viewportY, type } = terminal.buffer?.active ?? {};
  const scroll = terminal.onScroll?.(() => {
    const current = terminal.buffer?.active;
    // 과거 출력을 읽는 동안 새 출력만 추가돼도 onScroll이 온다.
    if (current && current.viewportY === viewportY && current.type === type) return;
    setHoveredLink(terminal, null);
    terminal.element?.removeAttribute("title");
  });
  hovered.set(terminal, { url, scroll });
}

export function hoveredLink(terminal: object): string | null {
  return hovered.get(terminal)?.url ?? null;
}
