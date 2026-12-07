/** 분할 창 사이 이동 — 방향별 이웃 창 고르기(단축키 `focus-pane-*`). */

import { describe, expect, it } from "vitest";
import { neighborPane, type FocusDirection, type PaneBox } from "./paneFocus";

function box(leafId: string, left: number, top: number, width: number, height: number): PaneBox {
  return { leafId, left, top, width, height };
}

/** 왼쪽 위가 (0,0)인 2×2 — A B / C D. */
const GRID: PaneBox[] = [
  box("a", 0, 0, 500, 400),
  box("b", 500, 0, 500, 400),
  box("c", 0, 400, 500, 400),
  box("d", 500, 400, 500, 400),
];

const moves = (panes: PaneBox[], from: string): Record<FocusDirection, string | null> => ({
  left: neighborPane(panes, from, "left"),
  right: neighborPane(panes, from, "right"),
  up: neighborPane(panes, from, "up"),
  down: neighborPane(panes, from, "down"),
});

describe("neighborPane", () => {
  it("창이 둘일 때: 서로 쪽으로만 간다", () => {
    const pair = [box("a", 0, 0, 500, 800), box("b", 500, 0, 500, 800)];
    expect(moves(pair, "a")).toEqual({ left: null, right: "b", up: null, down: null });
    expect(moves(pair, "b")).toEqual({ left: "a", right: null, up: null, down: null });
  });

  it("2×2에서는 그 방향의 창으로 가고, 가장자리 밖으로는 가지 않는다", () => {
    expect(moves(GRID, "a")).toEqual({ left: null, right: "b", up: null, down: "c" });
    expect(moves(GRID, "b")).toEqual({ left: "a", right: null, up: null, down: "d" });
    expect(moves(GRID, "c")).toEqual({ left: null, right: "d", up: "a", down: null });
    expect(moves(GRID, "d")).toEqual({ left: "c", right: null, up: "b", down: null });
  });

  it("한쪽이 두 칸에 걸쳐 있으면(세로로 긴 창) ←는 겹치는 쪽 중 먼저 그려진 창, ↓는 없다", () => {
    // A | B      A(0,0,500,400) C(0,400,500,400) B(500,0,500,800)
    // C |
    const tall = [box("a", 0, 0, 500, 400), box("c", 0, 400, 500, 400), box("b", 500, 0, 500, 800)];
    expect(moves(tall, "b")).toEqual({ left: "a", right: null, up: null, down: null });
    expect(moves(tall, "a")).toEqual({ left: null, right: "b", up: null, down: "c" });
    expect(moves(tall, "c")).toEqual({ left: null, right: "b", up: "a", down: null });
  });

  it("분할선을 끌어 만든 배치에서는 가까운 쪽의 가운데가 이웃이다", () => {
    // A | B          a(0,0,500,800)   b(500,0,500,400)
    // A | C | D      c(500,400,333,400) d(833,400,167,400)
    const dragged = [box("a", 0, 0, 500, 800), box("b", 500, 0, 500, 400), box("c", 500, 400, 333, 400), box("d", 833, 400, 167, 400)];
    // D의 왼쪽에는 C와 A가 둘 다 닿아 있다 — 가운데가 가까운 C.
    expect(moves(dragged, "d")).toEqual({ left: "c", right: null, up: "b", down: null });
    expect(moves(dragged, "b")).toEqual({ left: "a", right: null, up: null, down: "c" });
  });

  it("분할선 두께와 반올림 오차(1px 안)는 같은 자리로 본다", () => {
    const gapped = [box("a", 0, 0, 498.6, 800), box("b", 502.6, 0, 497.4, 800)];
    expect(neighborPane(gapped, "a", "right")).toBe("b");
    expect(neighborPane([box("a", 0, 0, 500.4, 800), box("b", 500, 0, 500, 800)], "a", "right")).toBe("b");
  });

  it("초점 창이 목록에 없거나 창이 없으면 아무 데도 가지 않는다", () => {
    expect(neighborPane(GRID, "gone", "left")).toBeNull();
    expect(neighborPane([], "a", "right")).toBeNull();
  });
});
