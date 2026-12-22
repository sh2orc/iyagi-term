import { expect, it } from "vitest";
import { filterPositions, placementFloor, planRoomPlacement } from "./roomPlacementPlan";

const group = { id: "g", name: "Ship", members: ["a", "hidden", "b"], arranged: true };

it("저장 번호와 공간 번호의 차이는 두 번호가 있는 방만 비교하고 각 목록 순서를 지킨다", () => {
  const rooms = new Map(["a", "b", "c", "d", "e"].map(id => [id, id]));
  const plan = planRoomPlacement(group, new Set(["c", "d", "e"]), [])!;
  const { rows, savedRows } = placementFloor(plan, rooms, new Set(["d"]), room => room !== "e");
  const saved = filterPositions(savedRows, "different");
  expect(saved.counts).toEqual({ all: 5, different: 2, earlier: 1, later: 1, same: 2, outside: 1 });
  expect(saved.matches.map(row => row.id)).toEqual(["a", "d"]);
  expect(filterPositions(rows, "different").matches.map(row => row.id)).toEqual(["d", "a"]);
  expect(filterPositions(rows, "earlier").matches.map(row => row.id)).toEqual(["d"]);
  expect(filterPositions(rows, "later").matches.map(row => row.id)).toEqual(["a"]);
  expect(filterPositions(savedRows, "same").matches.map(row => row.id)).toEqual(["b", "c"]);
  expect(filterPositions(savedRows, "outside").matches.map(row => row.id)).toEqual(["e"]);
  expect(filterPositions(rows, "all").matches).toBe(rows);
  expect(filterPositions(rows, "all").counts.outside).toBe(0);
});

it("저장 위치를 유지하면서 현재 보기에 포함된 고정 방부터 공간 번호를 매긴다", () => {
  const rooms = new Map(["a", "b", "c", "d", "e"].map(id => [id, id]));
  const plan = planRoomPlacement(group, new Set(["c", "d", "e"]), [], "after", "a")!;
  const projected = placementFloor(plan, rooms, new Set(["d", "hidden", "b"]));
  expect(projected.rows.map(({ room, floor }) => [room, floor.position, floor.saved, floor.pinned])).toEqual([
    ["d", 1, 3, true], ["b", 2, 6, true], ["a", 3, 1, false], ["c", 4, 2, false], ["e", 5, 4, false],
  ]);
  expect(projected.positions).toBe("1, 4–5");
  expect(projected.reordered).toBe(true);
  expect(projected.savedRows.map(({ room, floor }) => [room, floor.saved, floor.position])).toEqual([
    ["a", 1, 3], ["c", 2, 4], ["d", 3, 1], ["e", 4, 5], ["b", 6, 2],
  ]);
  expect(projected.pinnedCount).toBe(2);
  expect(projected.hiddenCount).toBe(1);
  expect(placementFloor(plan, rooms).positions).toBe("2–4");
  const filtered = placementFloor(plan, rooms, undefined, room => room === "e");
  expect(filtered.rows.map(({ room }) => room)).toEqual(["a", "e", "b"]);
  expect(filtered.leaving).toBe(2);
  expect([...filtered.leavingIds]).toEqual(["c", "d"]);
  expect(filtered.savedRows.map(({ room, floor }) => [room, floor.saved, floor.position])).toEqual([
    ["a", 1, 1], ["c", 2, undefined], ["d", 3, undefined], ["e", 4, 2], ["b", 6, 3],
  ]);
  expect(filtered.positions).toBe("2");
  expect(filtered.reordered).toBe(false);
  expect(placementFloor(plan, rooms, undefined, () => false).positions).toBe("");
  expect(plan.members).toEqual(["a", "c", "d", "e", "hidden", "b"]);
});

it("고정으로 선택 순서가 뒤집힐 때만 알리고 번호 이동과 구간 분리는 구분한다", () => {
  const rooms = new Map(["a", "b", "c", "d"].map(id => [id, id]));
  const plan = planRoomPlacement(group, new Set(["c", "d"]), [])!;
  const contiguous = placementFloor(plan, rooms, new Set(["a", "b", "d"]));
  expect(contiguous.positions).toBe("3–4");
  expect(contiguous.reordered).toBe(true);
  const split = placementFloor(plan, rooms, new Set(["c"]));
  expect(split.positions).toBe("1, 4");
  expect(split.reordered).toBe(false);
  expect(placementFloor(plan, rooms, new Set(["d"]), id => id !== "c").reordered).toBe(false);
});

it("맨 앞·맨 뒤·기존 방 앞 배치에서 선택 순서를 유지하고 같은 방은 한 번만 넣는다", () => {
  const selected = new Set(["c", "a", "d"]);
  expect(planRoomPlacement(group, selected, [])?.members).toEqual(["hidden", "b", "c", "a", "d"]);
  expect(planRoomPlacement(group, selected, [], "start")?.members).toEqual(["c", "a", "d", "hidden", "b"]);
  expect(planRoomPlacement(group, selected, [], "end", "b")?.members).toEqual(["hidden", "c", "a", "d", "b"]);
  expect(planRoomPlacement(group, selected, [], "end", "a")).toBeUndefined();
  expect(planRoomPlacement(group, selected, [], "end", "missing")).toBeUndefined();
  expect(group.members).toEqual(["a", "hidden", "b"]);
  expect([...selected]).toEqual(["c", "a", "d"]);
});

it("새 방만 추가할 때는 기존 방을 이동 기록에서 빼고 자동 정렬의 숨겨진 자리를 지킨다", () => {
  const selected = new Set(["c", "a", "d"]);
  expect(planRoomPlacement(group, selected, [], "incoming")).toEqual({
    ids: ["c", "d"], members: ["a", "hidden", "b", "c", "d"], incoming: 2, existing: 1,
  });
  const roster = ["b", "a", "other"].map(id => ({ id }));
  expect(planRoomPlacement({ ...group, arranged: false }, selected, roster, "incoming")?.members)
    .toEqual(["b", "hidden", "a", "c", "d"]);
  expect(planRoomPlacement(group, new Set(["b"]), [], "incoming")).toBeUndefined();
});

it("기준 방 바로 뒤는 숨은 방 앞일 수 있고 자동 정렬과 수동 배치의 기준이 다르다", () => {
  const selected = new Set(["d", "c"]);
  const roster = ["b", "a"].map(id => ({ id }));
  expect(planRoomPlacement(group, selected, roster, "after", "a")?.members)
    .toEqual(["a", "d", "c", "hidden", "b"]);
  const auto = { ...group, arranged: false };
  expect(planRoomPlacement(auto, selected, roster, "after", "a")?.members)
    .toEqual(["b", "hidden", "a", "d", "c"]);
  expect(planRoomPlacement(auto, selected, roster, "before", "a")?.members)
    .toEqual(["b", "hidden", "d", "c", "a"]);
  for (const mode of ["before", "after"] as const) {
    expect(planRoomPlacement(group, selected, roster, mode)).toBeUndefined();
    expect(planRoomPlacement(group, new Set(["a", "d"]), roster, mode, "a")).toBeUndefined();
    expect(planRoomPlacement(group, selected, roster, mode, "missing")).toBeUndefined();
  }
});
