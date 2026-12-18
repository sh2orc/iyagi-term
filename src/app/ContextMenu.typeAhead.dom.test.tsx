// @vitest-environment happy-dom
/**
 * 메뉴 type-ahead: 첫 글자로 돌아 다니는 것에 더해, 연이어 친 글자를 접두사로 맞춘다
 * ("c", "l" → Clear). 접두사는 TYPEAHEAD_PREFIX_MS 안에 온 keydown만 이어 붙인다.
 */

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ContextMenuList, TYPEAHEAD_PREFIX_MS } from "./ContextMenu";
import type { ContextMenuEntry } from "./contextMenuTypes";

const english: ContextMenuEntry[] = [
  { kind: "item", id: "copy", label: "Copy" },
  { kind: "item", id: "copy-link", label: "Copy link" },
  { kind: "item", id: "paste", label: "Paste" },
  { kind: "item", id: "select-all", label: "Select all" },
  { kind: "item", id: "clear", label: "Clear" },
];

const korean: ContextMenuEntry[] = [
  { kind: "item", id: "copy", label: "복사" },
  { kind: "item", id: "paste", label: "붙여넣기" },
  { kind: "item", id: "clear", label: "화면 지우기" },
  { kind: "item", id: "bg", label: "배경색 지정…" },
];

/** 실제 ContextMenu와 같은 모양: 활성 항목을 상태로 들고 있어 다음 키가 옮겨진 자리에서 본다. */
function Host({ entries, start, onActiveChange }: {
  entries: ContextMenuEntry[];
  start: string | null;
  onActiveChange: (id: string | null) => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(start);
  return (
    <ContextMenuList entries={entries} x={0} y={0} ariaLabel="Menu" activeId={activeId}
      onActiveChange={(id) => { onActiveChange(id); setActiveId(id); }}
      onClose={() => undefined} onSelect={() => undefined} />
  );
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
});

function open(entries: ContextMenuEntry[] = english, start: string | null = null) {
  vi.useFakeTimers();
  const moves: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  act(() => root.render(<Host entries={entries} start={start} onActiveChange={(id) => { if (id) moves.push(id); }} />));
  const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  return {
    moves,
    press(key: string) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      act(() => menu.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
    },
  };
}

it('연이어 친 글자는 접두사가 된다 — "c", "l"은 Copy에서 멈추지 않고 Clear로 간다', () => {
  const session = open();
  session.press("c");
  session.press("l");
  expect(session.moves).toEqual(["copy", "clear"]);
});

it("접두사는 목록 처음부터 찾는다 — Copy 뒤에 Copy link가 있어도 \"co\"는 Copy에 머문다", () => {
  const session = open();
  session.press("c");
  session.press("o");
  expect(session.moves).toEqual(["copy", "copy"]);
});

it("세 번째 글자까지 이어 입력하면 Clear terminal에서 Close pane으로 이동한다", () => {
  const session = open([
    { kind: "item", id: "copy", label: "Copy" },
    { kind: "item", id: "clear", label: "Clear terminal" },
    { kind: "item", id: "close", label: "Close pane" },
  ]);
  for (const key of "clo") session.press(key);
  expect(session.moves).toEqual(["copy", "clear", "close"]);
});

it("같은 글자를 이어 치면 그 글자로 계속 돈다", () => {
  const session = open();
  for (const _ of "ccc") session.press("c");
  expect(session.moves).toEqual(["copy", "copy-link", "clear"]);
});

it("접두사에 맞는 항목이 없으면 방금 글자부터 다시 찾는다", () => {
  const session = open();
  session.press("c");
  session.press("s"); // "cs"는 없다 → "s"로 Select all
  session.press("e"); // 이어 친 글자라 "se"가 된다
  expect(session.moves).toEqual(["copy", "select-all", "select-all"]);
});

it("잠깐 쉬면 다시 한 글자부터 찾는다", () => {
  const session = open();
  session.press("c");
  vi.advanceTimersByTime(TYPEAHEAD_PREFIX_MS + 1);
  session.press("l"); // Copy 뒤에 l로 시작하는 항목은 없다
  expect(session.moves).toEqual(["copy"]);
});

it("방향키로 옮기면 접두사가 끊긴다", () => {
  const session = open();
  session.press("c");
  session.press("ArrowDown");
  session.press("l");
  expect(session.moves).toEqual(["copy", "copy-link"]);
});

it("한글 자판의 자모 두 개는 접두사가 되지 않고 첫소리로 계속 돈다", () => {
  const session = open(korean);
  for (const _ of "ㅂㅂㅂ") session.press("ㅂ");
  expect(session.moves).toEqual(["copy", "paste", "bg"]);
});
