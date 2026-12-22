import { expect, it } from "vitest";
import { compareRoomLayouts, currentLayout, currentRoomSlots, historyStep, historyTarget, recordMove,
  projectRoomFloor, restoredRoomIds, restoreVisibility, type RoomHistory, type RoomMove } from "./roomPlacementHistory";

it("현재 위치는 숨은 방의 저장 순서를 포함하고 자동 정렬에는 번호를 붙이지 않는다", () => {
  const manual = { id: "g", name: "Ship", members: ["hidden", "b"], arranged: true };
  const auto = { id: "auto", name: "Auto", members: ["a"] };
  const slots = currentRoomSlots([manual, auto], ["b", "a"]);
  expect(slots.get("b")).toEqual({ group: manual, position: 2 });
  expect(slots.get("a")).toEqual({ group: auto, position: undefined });
  expect(slots.has("hidden")).toBe(false);
});

it("복원 후 공간 번호에는 검색에 돌아오는 방과 고정 우선순위를 반영하고 현재 보이는 방만 반환한다", () => {
  const target = [
    { id: "g", name: "Ship", members: ["a", "hidden", "b", "leaves", "returns", "c"], arranged: true },
    { id: "s", name: "Source", members: ["d", "e", "f"] },
    { id: "t", name: "Next", members: ["g", "h"] },
  ];
  const listed = ["a", "c", "leaves", "d", "g"];
  const rooms = new Map([...listed, "b", "e", "f", "h"].map(id => [id, { position: undefined }]));
  const visibility = { returning: new Set(["returns"]), leaving: new Set(["leaves"]) };
  const pins = new Set(["c", "returns", "e"]);
  const { positions } = projectRoomFloor(target, [], listed, rooms, {
    ...visibility, pins, rosterOrder(ids) {
      expect(ids).toEqual(new Set(["d", "e", "f", "g", "h"]));
      return ["h", "f", "g", "d", "e"];
    },
  });
  // Ship: returns, c, a, b. Source: e, f, d. Next: h, g.
  expect(positions).toEqual(new Map([["c", 2], ["a", 3], ["d", 3], ["g", 2]]));
});

it("고정 방 이동으로 출발·도착 그룹에서 공간 번호만 바뀌는 방과 저장 위치가 바뀌는 방을 구분한다", () => {
  const source = { id: "s", name: "Source", members: ["a", "pin", "b"], arranged: true };
  const destination = { id: "d", name: "Ship", members: ["c", "hidden"], arranged: true };
  const target = [{ ...source, members: ["a", "b"] }, { ...destination, members: ["c", "hidden", "pin"] }];
  const rooms = new Map([["pin", { position: 1 }], ["a", { position: 2 }], ["b", { position: 3 }], ["c", { position: 1 }]]);
  const impact = compareRoomLayouts([source, destination], target);
  const options = { pins: new Set(["pin"]), leaving: new Set<string>() };
  const preview = projectRoomFloor(target, impact.changes, ["a"], rooms, {
    ...options, destination: { groupId: "d", rows: [{ id: "pin" }, { id: "c" }] },
  });
  expect(preview.shifted).toEqual(new Map([["a", 1], ["c", 2]]));
  expect(preview.positions.get("b")).toBe(2);
  expect(preview.positions.has("hidden")).toBe(false);
  expect(projectRoomFloor(target, impact.changes, [], rooms, options)).toEqual(preview);
});

it("검색에 다시 나타나는 고정 방이 자동 정렬 그룹의 번호를 바꿔도 이름은 노출하지 않는다", () => {
  const group = { id: "g", name: "Ship", members: ["a", "b"] };
  const target = [{ ...group, members: ["a", "b", "pin"] }];
  const impact = compareRoomLayouts([group], target);
  const rooms = new Map([["a", { position: 1 }], ["b", { position: 2 }]]);
  const floor = projectRoomFloor(target, impact.changes, [], rooms, {
    pins: new Set(["pin"]), leaving: new Set(), returning: new Set(["pin"]), rosterOrder: ids => [...ids],
  });
  expect(floor.shifted).toEqual(new Map([["a", 2], ["b", 3]]));
  expect(floor.positions.has("pin")).toBe(false);
});

it("여러 단계를 복원하면 실제로 위치가 달라진 이동 대상만 한 번씩 찾는다", () => {
  const first = recordMove(undefined, { ...move("a", "b"), ids: ["left", "unchanged"] })!;
  const second = recordMove(first, { ...move("b", "c"), ids: ["right", "left"] })!;
  const changes = [{ id: "neighbour" }, { id: "left" }, { id: "right" }];
  expect(restoredRoomIds(second, 0, changes)).toEqual(["left", "right"]);
  expect(restoredRoomIds(historyTarget(second, 0)!.next, 2, changes)).toEqual(["left", "right"]);
  expect(restoredRoomIds(second, 1, [])).toEqual([]);
});

it("복원 후 검색 결과에 남는 방을 먼저 찾고 검색 이외의 조건으로 숨은 방은 제외한다", () => {
  const source = { id: "s", name: "Source", members: ["leaves", "stays"] };
  const target = { id: "t", name: "Target", members: ["returns", "excluded"] };
  const { changes } = compareRoomLayouts([source, target], [
    { ...source, members: target.members }, { ...target, members: source.members },
  ]);
  const search = {
    query: "Source",
    canReveal: (id: string) => id === "returns",
    matches: (id: string, name: string) => id === "stays" || name === "Source",
    clear() {},
  };
  const visible = new Set(source.members);
  const result = restoreVisibility(changes, visible, search);
  expect([...result.returning]).toEqual(["returns"]);
  expect([...result.leaving]).toEqual(["leaves"]);
  expect(result.focusId).toBe("stays");
  expect(restoreVisibility(changes, visible, search, ["returns", "stays"]).focusId).toBe("stays");
  expect(restoreVisibility(changes, visible, search, ["leaves", "returns"]).focusId).toBe("returns");
  expect(restoreVisibility(changes, visible, search, ["leaves", "excluded"]).focusId).toBe("stays");
  expect(restoreVisibility(changes, new Set(["leaves"]), search).focusId).toBe("returns");
  expect(restoreVisibility(changes, visible).focusId).toBe("leaves");
  expect(restoreVisibility(changes, visible, undefined, ["stays"]).focusId).toBe("stays");
});

function move(before: string, after: string): RoomMove {
  return { before, after, ids: ["a"], action: "move", destination: "Release" };
}

it("배치 비교는 수동 순서와 그룹 생성·삭제를 포함하고 자동 정렬의 배열 순서는 무시한다", () => {
  const auto = { id: "g", name: "Source", members: ["a", "b", "c"] };
  const previous = { id: "old", name: "Previous", members: ["d", "hidden"], arranged: true };
  const next = { id: "new", name: "New", members: ["d", "a", "e"], arranged: true };
  const result = compareRoomLayouts([auto, previous], [{ ...auto, members: ["c", "b"] }, next]);
  expect(result.created).toEqual([next]);
  expect(result.removed).toEqual([previous]);
  expect(result.changes).toEqual([
    { id: "d", from: { group: previous, position: 1 }, to: { group: next, position: 1 } },
    { id: "a", from: { group: auto }, to: { group: next, position: 2 } },
    { id: "e", to: { group: next, position: 3 } },
    { id: "hidden", from: { group: previous, position: 2 } },
  ]);
  expect(compareRoomLayouts([auto], [{ ...auto, arranged: true }]).changes).toHaveLength(3);
  expect(compareRoomLayouts([previous], [previous]).changes).toEqual([]);
});

it("최근 열 번까지만 보관하고 첫 상태부터 마지막 상태까지 같은 순서로 복원한다", () => {
  let history: RoomHistory | undefined;
  for (let i = 0; i < 12; i++) history = recordMove(history, move(String(i), String(i + 1)));
  expect(history!.moves).toHaveLength(10);
  for (let i = 12; i > 2; i--) {
    const step = historyStep(history!, false)!;
    expect(step.expected).toBe(String(i));
    expect(step.snapshot).toBe(String(i - 1));
    history = step.next;
  }
  expect(historyStep(history!, false)).toBeUndefined();
  for (let i = 2; i < 12; i++) {
    expect(currentLayout(history!)).toBe(String(i));
    history = historyStep(history!, true)!.next;
  }
  expect(currentLayout(history!)).toBe("12");
  expect(historyStep(history!, true)).toBeUndefined();
});

it("여러 단계 복원은 보관 중인 범위에서 한 번에 이동하고 양쪽 기록을 유지한다", () => {
  let history: RoomHistory | undefined;
  for (let i = 0; i < 12; i++) history = recordMove(history, move(String(i), String(i + 1)));
  const start = historyTarget(history!, 0)!;
  expect(start.expected).toBe("12");
  expect(start.snapshot).toBe("2");
  expect(start.move).toBe(history!.moves[0]);
  expect(start.next.moves).toBe(history!.moves);
  for (const index of [-1, 0, 1.5, 11, NaN]) expect(historyTarget(start.next, index)).toBeUndefined();
  const middle = historyTarget(start.next, 6)!;
  expect(middle.expected).toBe("2");
  expect(middle.snapshot).toBe("8");
  expect(middle.move).toBe(history!.moves[5]);
  expect(historyStep(middle.next, false)?.snapshot).toBe("7");
  expect(historyStep(middle.next, true)?.snapshot).toBe("9");
  expect(historyTarget(middle.next, 10)?.snapshot).toBe("12");
  expect(historyStep(recordMove(middle.next, move("8", "new"))!, true)).toBeUndefined();
});

it("같은 배치는 다시 적용할 기록을 보존하고 새 배치나 외부 수정은 이전 기록과 섞이지 않는다", () => {
  const first = recordMove(undefined, move("A", "B"))!;
  const second = recordMove(first, move("B", "C"))!;
  const undo = historyStep(second, false)!.next;
  expect(recordMove(undo, move("B", "B"))).toBe(undo);
  expect(historyStep(undo, true)?.snapshot).toBe("C");
  const branch = recordMove(undo, move("B", "D"))!;
  expect(historyStep(branch, true)).toBeUndefined();
  expect(historyStep(branch, false)?.snapshot).toBe("B");
  expect(recordMove(branch, move("external", "new"))!.moves).toHaveLength(1);
});
