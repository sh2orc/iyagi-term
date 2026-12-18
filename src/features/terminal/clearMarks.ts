/**
 * 화면 지우기 지점(세션별).
 *
 * 저널 재생은 세션의 첫 출력부터 화면을 다시 그린다. 지운 뒤 다시 붙거나(재접속)
 * 앱을 다시 켜도 지운 내용이 돌아오지 않게, "몇 번 레코드까지 지웠는지"만 기억해
 * 재생이 그 레코드를 지나는 순간 똑같이 지운다. 출력 내용은 저장하지 않는다.
 * 세션 id는 다시 쓰이지 않으므로 가장 최근 것만 남긴다.
 */

import { maxSequence, parseSequence, sequenceValue, type SequenceValue } from "./sequence";

const STORAGE_KEY = "iyagi.terminal-clear-marks.v1";
export const CLEAR_MARKS_RETAINED = 64;

type ClearMark = [sessionId: string, seq: SequenceValue];

function readMarks(): ClearMark[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter(
      (entry): entry is ClearMark =>
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        entry[0].length > 0 &&
        entry[0].length <= 128 &&
        (parseSequence(entry[1]) ?? 0n) > 0n,
    );
  } catch {
    return [];
  }
}

function writeMarks(marks: ClearMark[]): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(marks));
  } catch {
    // 저장소가 막혀도 이번 실행 동안은 pipeline이 지점을 기억한다.
  }
}

/** 이 세션을 마지막으로 지운 지점(레코드 seq). 없으면 null. */
export function loadClearMark(sessionId: string): SequenceValue | null {
  const marks = readMarks();
  const index = marks.findIndex(([id]) => id === sessionId);
  if (index < 0) return null;
  const [found] = marks.splice(index, 1);
  // 다시 붙는 세션의 지점은 가장 최근으로 옮긴다 — 지운 순서로만 밀어내면 계속 쓰는 터미널의 지점이
  // 다른 세션 64번의 지우기 뒤에 사라져, 다음 재생이 지운 출력을 되살렸다.
  if (index !== marks.length) writeMarks([...marks, found]);
  return sequenceValue(parseSequence(found[1])!);
}

/** 뒤처진 창에서 지워도 같은 세션의 지점은 후퇴하지 않으며, 가장 최근으로 옮긴다. */
export function saveClearMark(sessionId: string, seq: SequenceValue): void {
  const parsed = parseSequence(seq);
  if (parsed === null || parsed === 0n || sessionId.length === 0) return;
  const stored = readMarks();
  const previous = stored.find(([id]) => id === sessionId)?.[1] ?? 0;
  const marks = stored.filter(([id]) => id !== sessionId);
  marks.push([sessionId, maxSequence(previous, seq)]);
  writeMarks(marks.slice(-CLEAR_MARKS_RETAINED));
}
