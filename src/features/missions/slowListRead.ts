/**
 * 작업 목록 읽기가 늦어지고 있는가 — 화면이 직접 읽든 데몬 알림 뒤 배경에서 읽든 함께 본다.
 *
 * 작업이 도는 동안 배경 읽기는 계속 일어나고 대부분 바로 끝난다. 그때마다 알리면 화면이
 * 깜빡이므로 SLOW_MS를 넘긴 읽기만 알린다. 알림이 연달아 오면 다음 읽기가 늦는지는
 * 모으는 시간(SUMMARY_REFRESH_DELAY_MS, 1초)과 SLOW_MS가 지나야 알 수 있으므로, 늦은 읽기가 끝난 뒤
 * KEEP_MS 동안은 유지해 안내가 꺼졌다 켜지지 않게 한다.
 */

import { create } from "zustand";

const SLOW_MS = 400;
const KEEP_MS = 2000;

export const useSlowListRead = create<boolean>(() => false);

/** 진행 중인 읽기(시작 타이머)와 그 읽기가 늦었는지. */
const reads = new Map<ReturnType<typeof setTimeout>, boolean>();
let hide: ReturnType<typeof setTimeout> | undefined;

/** 읽기 시작을 알린다. 반환한 함수는 성공·실패와 관계없이 끝났을 때 부른다. */
export function trackListRead(): () => void {
  const timer = setTimeout(() => {
    reads.set(timer, true);
    clearTimeout(hide);
    useSlowListRead.setState(true);
  }, SLOW_MS);
  reads.set(timer, false);
  return () => {
    clearTimeout(timer);
    const slow = reads.get(timer);
    reads.delete(timer);
    if (slow && ![...reads.values()].includes(true)) {
      hide = setTimeout(() => useSlowListRead.setState(false), KEEP_MS);
    }
  };
}

/** 연결이 바뀌면 이전 연결의 읽기는 끝났다는 소식이 오지 않을 수 있다. */
export function forgetListReads(): void {
  for (const timer of reads.keys()) clearTimeout(timer);
  reads.clear();
  clearTimeout(hide);
  useSlowListRead.setState(false);
}
