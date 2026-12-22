import { expect, it } from "vitest";
import { filterLayoutRows, indexLayoutRoutes } from "./roomLayoutFilter";
import { filterPositions } from "./roomPlacementPlan";

const group = (name: string) => ({ group: { id: name, name, members: [] } });
const room = (id: string, label: string) => ({ mission: { id }, label, key: "group:" + label });

it("이름이 겹치는 그룹과 반대 방향의 경로를 구분하고 저장소 경로는 묶는다", () => {
  const rows = [
    { room: room("a", "Ship"), from: group("Ship"), to: group("Review") },
    { room: room("b", "Ship QA"), from: group("Ship QA"), to: group("Review") },
    { room: room("c", "Review"), from: group("Review"), to: group("Ship") },
    { room: room("d", "Ship"), from: group("Ship") },
    { room: { mission: { id: "e" }, label: "/web", key: "repo:/web" }, to: group("Ship") },
    { room: { mission: { id: "f" }, label: "/api", key: "repo:/api" }, to: group("Ship") },
  ];
  const index = indexLayoutRoutes(rows);
  expect(index.routes.size).toBe(5);
  expect(filterLayoutRows(rows, index, index.byRoom.get("a")!, "all").matches).toEqual([rows[0]]);
  expect(filterLayoutRows(rows, index, index.byRoom.get("e")!, "all").matches).toEqual(rows.slice(4));
});

it("세 목록은 경로를 공유하고 변경 없는 방과 검색에서 빠질 방을 각각의 목록에만 센다", () => {
  const source = group("Source");
  const ship = group("Ship");
  const moved = room("moved", "Source");
  const exits = room("exits", "Source");
  const savedRows = [
    { room: room("stable", "Ship"), floor: { saved: 1, position: 2, pinned: false } },
    { room: moved, floor: { saved: 3, position: 1, pinned: true } },
    { room: exits, floor: { saved: 4, pinned: false } },
  ];
  const index = indexLayoutRoutes([
    { room: moved, from: source, to: ship },
    { room: exits, from: source, to: ship },
    { room: room("stays", "Source"), floorOnly: 1 },
  ], { name: "Ship", savedRows });
  const route = (id: string) => index.byRoom.get(id)!;
  expect(index.routes.get(route("stable"))).toMatchObject({ changes: 0, saved: 1, floor: 1 });
  expect(index.routes.get(route("stays"))).toMatchObject({ changes: 1, saved: 0, floor: 0 });
  expect(index.routes.get(route("moved"))).toMatchObject({ changes: 2, saved: 2, floor: 1 });
  expect([...index.linkedSlots.keys()]).toEqual(["moved", "exits"]);
  expect(index.linkedSlots.get("moved")).toMatchObject({ saved: 3, position: 1 });
  expect(index.linkedSlots.get("exits")?.saved).toBe(4);
  expect(index.linkedSlots.get("exits")?.position).toBeUndefined();
  const selected = route("moved");
  const options = { selected, keyOf: (row: typeof savedRows[number]) => route(row.room.mission.id) };
  const filtered = filterPositions(savedRows, "different", options);
  expect(filtered.matches).toEqual([savedRows[1]]);
  expect(filtered.counts).toEqual({ all: 2, earlier: 1, later: 0, same: 0, different: 1, outside: 1 });
  expect(filtered.total).toBe(2);
  expect(filtered.routeCounts.get(route("stable"))).toBe(1);
  expect(filterPositions(savedRows, "outside", options).matches).toEqual([savedRows[2]]);
  expect(filterPositions(savedRows, "all", options).matches).toEqual(savedRows.slice(1));
});

it("검색 결과에 경로와 복원 유형을 교차 적용하고 빈 교집합에서도 각 조건의 건수를 유지한다", () => {
  const rows = [
    { room: room("a", "Ship"), from: group("Ship"), to: group("Review") },
    { room: room("b", "Ship"), from: group("Ship"), to: group("Ship") },
    { room: room("c", "Ship"), floorOnly: 1 },
    { room: room("d", "Ship") },
  ];
  const index = indexLayoutRoutes(rows);
  const within = index.byRoom.get("b")!;
  const move = index.byRoom.get("a")!;
  const direct = new Set(["a"]);
  const result = filterLayoutRows(rows, index, within, "direct", direct);
  expect(result.matches).toEqual([]);
  expect(result.total).toBe(1);
  expect(result.routeCounts.get(move)).toBe(1);
  expect(result.counts).toEqual({ all: 3, direct: 0, indirect: 1, floorOnly: 1, unchanged: 1, leaving: 0 });
  const exits = filterLayoutRows(rows.slice(0, 2), index, move, "leaving", direct, new Set(["a"]));
  expect(exits.matches).toEqual([rows[0]]);
  expect(exits.counts.direct).toBe(1);
  expect(exits.counts.leaving).toBe(1);
  expect(filterLayoutRows(rows.slice(2), index, within, "all").counts.all).toBe(2);
});
