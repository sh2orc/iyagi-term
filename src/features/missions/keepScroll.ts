import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * 내용을 다시 읽는 동안 잠깐 비었다 돌아오면 스크롤 영역이 접히면서 읽던 위치가 맨 위로 돌아간다.
 * 비기 직전 위치를 기억했다가 내용이 돌아오면 되돌린다.
 * shortcut: 다시 읽는 동안 사용자가 위로 올린 스크롤도 되돌린다, 다시 읽기가 눈에 띄게 길어지면 접힌 뒤 위치와 비교한다.
 */
export function useKeptScroll(inside: RefObject<HTMLElement>, area: string, filled: boolean) {
  const kept = useRef<number | null>(null);
  // 렌더 중에는 아직 이전 화면이라 접히기 전 위치를 읽을 수 있다.
  if (!filled && kept.current === null) kept.current = inside.current?.closest<HTMLElement>(area)?.scrollTop ?? null;
  useLayoutEffect(() => {
    if (!filled || kept.current === null) return;
    const node = inside.current?.closest<HTMLElement>(area);
    if (node && node.scrollTop < kept.current) node.scrollTop = kept.current;
    kept.current = null;
  }, [filled, inside, area]);
}
