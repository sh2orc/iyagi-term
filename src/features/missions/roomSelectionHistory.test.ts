import { expect, it } from "vitest";
import { compareSelection, moveSelectionZone, refineRooms, relativeSelectionIndex, retainRefinements,
  selectionAt, selectionZones, type SelectionHistory } from "./roomSelectionHistory";

it("기준 앞뒤로 옮길 때 원래 자리가 빠지는 방향과 이미 붙어 있는 경우를 반영한다", () => {
  const ids = ["a", "b", "c", "d", "e"];
  for (const side of ["before", "after"] as const) {
    for (const [from, id] of ids.entries()) {
      for (const [anchor, target] of ids.entries()) {
        const to = relativeSelectionIndex(from, anchor, side);
        if (from === anchor) {
          expect(to).toBe(from);
          continue;
        }
        const moved = ids.filter(item => item !== id);
        moved.splice(to, 0, id);
        expect(moved.indexOf(id)).toBe(to);
        expect(moved.indexOf(target)).toBe(to + (side === "before" ? 1 : -1));
      }
    }
  }
});

it("선택 기록을 바로 이동하면 대상 순서를 모두 보이고 다른 단계의 오래된 대상은 거부한다", () => {
  const ids = new Set(["c", "a", "b"]);
  const middle = refineRooms(ids, undefined, { query: "#1" }, { matches: new Set(["c"]), keep: false })!;
  const last = refineRooms(middle.ids, middle.refinements, { query: "#2" }, { matches: new Set(["b"]), keep: true })!;
  const history = last.refinements!;
  expect(selectionAt(history, 0)).toBe(ids);
  expect(selectionAt(history, 1)).toBe(middle.ids);
  expect(selectionAt(history, 2)).toBe(last.ids);
  const list = { query: "#1", active: "b" };
  expect(refineRooms(last.ids, history, list, { position: 0, target: middle.ids })).toBeUndefined();
  expect(refineRooms(last.ids, history, list, { position: 3, target: ids })).toBeUndefined();
  const back = refineRooms(last.ids, history, list, { position: 0, target: ids })!;
  expect(back.list).toEqual({ query: "", active: "b" });
  expect(back.ids).toBe(ids);
  expect(back.refinements?.applied).toBe(0);
  expect(refineRooms(back.ids, back.refinements, back.list, "redo")?.ids).toBe(middle.ids);
  const forward = refineRooms(back.ids, back.refinements, back.list, { position: 2, target: last.ids })!;
  expect(forward.ids).toBe(last.ids);
  expect(refineRooms(forward.ids, forward.refinements, forward.list, "undo")?.list.query).toBe("#2");
});

it("검색 결과의 순서와 관계없이 원래 번호 순서를 지키고 새 선택은 다시 적용할 단계를 대체한다", () => {
  const ids = new Set(["c", "a", "b"]);
  const list = { query: "검토", zone: "group:Ship", active: "b" };
  const matches = new Set(["b", "c"]);
  const keep = refineRooms(ids, undefined, list, { matches, keep: true })!;
  expect([...keep.ids]).toEqual(["c", "b"]);
  expect(keep.list).toEqual({ query: "", active: "b" });
  const undo = refineRooms(keep.ids, keep.refinements, keep.list, "undo")!;
  expect(undo.list).toEqual(list);
  expect(undo.ids).toBe(ids);
  const redo = refineRooms(undo.ids, undo.refinements, undo.list, "redo")!;
  expect(redo.list).toEqual({ query: "", active: "b" });
  expect(redo.list.zone).toBeUndefined();
  const exclude = refineRooms(undo.ids, undo.refinements, undo.list, { matches, keep: false })!;
  expect([...exclude.ids]).toEqual(["a"]);
  expect(exclude.list.active).toBe("a");
  expect(refineRooms(exclude.ids, exclude.refinements, exclude.list, "redo")).toBeUndefined();
  expect(refineRooms(ids, undefined, list, { matches: new Set(["b", "gone"]), keep: true })).toBeUndefined();
});

it("선택 변경 10단계만 유지하고 오래된 방이 사라져도 가능한 다시 적용 단계를 보존한다", () => {
  let ids = new Set(Array.from({ length: 13 }, (_, i) => String(i)));
  let history: SelectionHistory | undefined;
  for (let i = 0; i < 12; i++) {
    const result = refineRooms(ids, history, { query: "#1" }, { matches: new Set([String(i)]), keep: false })!;
    ids = result.ids;
    history = result.refinements;
  }
  expect(history?.moves).toHaveLength(10);
  expect(history?.applied).toBe(10);
  const undo = refineRooms(ids, history, { query: "" }, "undo")!;
  expect([...undo.ids]).toEqual(["11", "12"]);
  const retained = retainRefinements(undo.refinements, id => id !== "10")!;
  expect(retained.applied).toBe(0);
  expect(retained.moves).toHaveLength(1);
  expect(refineRooms(undo.ids, retained, undo.list, "undo")).toBeUndefined();
  expect(refineRooms(undo.ids, retained, undo.list, "redo")?.ids).toBe(ids);
});

it("구역을 처음 선택한 순서로 묶고 구역 안의 방 순서와 실행 취소 위치를 보존한다", () => {
  const room = (id: string, key: string) => ({ key, mission: { id } });
  const a = room("a", "repo:Ship");
  const b = room("b", "group:Ship");
  const c = room("c", "repo:Ship");
  const d = room("d", "group:QA");
  const e = room("e", "group:Ship");
  const mixed = selectionZones([a, b, c, d, e]);
  expect(mixed.blocks).toBeUndefined();
  const order = mixed.grouped!;
  expect(order).toEqual(["a", "c", "b", "e", "d"]);
  expect(selectionZones([a, c, b, e, d]).grouped).toBeUndefined();
  const ids = new Set(["a", "b", "c", "d", "e"]);
  const list = { query: "", active: "e" };
  const grouped = refineRooms(ids, undefined, list, { kind: "group", order })!;
  expect(grouped.refinements?.moves[0]).toMatchObject({ kind: "group", changed: 4 });
  expect([...grouped.ids]).toEqual(order);
  const moved = refineRooms(grouped.ids, grouped.refinements, list,
    { kind: "move", active: "b", order: ["b", "a", "c", "e", "d"] })!;
  const undo = refineRooms(moved.ids, moved.refinements, moved.list, "undo")!;
  expect(undo.ids).toBe(grouped.ids);
  expect(undo.list.active).toBe("b");
  expect(refineRooms(undo.ids, undo.refinements, undo.list, "undo")?.ids).toBe(ids);
  expect(refineRooms(undo.ids, undo.refinements, undo.list, "redo")?.ids).toBe(moved.ids);
});

it("구역 단위로 이동할 때 내부 순서와 선택한 방을 유지하고 한 단계로 복원한다", () => {
  const room = (id: string, key: string) => ({ key, mission: { id } });
  const entries = [room("a", "repo:Ship"), room("c", "repo:Ship"), room("b", "group:Ship"),
    room("e", "group:Ship"), room("d", "group:QA")];
  const blocks = selectionZones(entries).blocks!;
  expect(moveSelectionZone(blocks, 0, -1)).toBeUndefined();
  expect(moveSelectionZone(blocks, 1, 1)).toBeUndefined();
  expect(moveSelectionZone(blocks, 2, 3)).toBeUndefined();
  expect(moveSelectionZone(blocks, 2, 0)?.order).toEqual(["d", "a", "c", "b", "e"]);
  expect(moveSelectionZone(blocks, 0, 2)?.order).toEqual(["b", "e", "d", "a", "c"]);
  const ids = new Set(entries.map(entry => entry.mission.id));
  const action = moveSelectionZone(blocks, 1, 0, "e")!;
  const moved = refineRooms(ids, undefined, { query: "" }, action)!;
  expect([...moved.ids]).toEqual(["b", "e", "a", "c", "d"]);
  expect(moved.refinements?.moves[0]).toMatchObject({ kind: "zone", key: "group:Ship", from: 2, to: 1, changed: 4 });
  expect(moved.list.active).toBe("e");
  const undo = refineRooms(moved.ids, moved.refinements, moved.list, "undo")!;
  expect(undo.ids).toBe(ids);
  expect(undo.list.active).toBe("e");
  expect(refineRooms(undo.ids, undo.refinements, undo.list, "redo")?.ids).toBe(moved.ids);
});

it("누락·중복·외부 ID와 필터가 남은 목록으로는 순서 변경 기록을 만들지 않는다", () => {
  const ids = new Set(["a", "b", "c"]);
  for (const order of [["b", "a"], ["b", "a", "a"], ["b", "a", "x"], ["a", "b", "c"]]) {
    expect(refineRooms(ids, undefined, { query: "" }, { kind: "group", order })).toBeUndefined();
  }
  for (const list of [{ query: "#2" }, { query: "", zone: "group:Ship" }]) {
    expect(refineRooms(ids, undefined, list, { kind: "move", order: ["c", "a", "b"] })).toBeUndefined();
  }
});

it("선택 기록은 방을 제외해 번호만 달라진 경우와 상대 순서가 바뀐 경우를 구분한다", () => {
  const full = new Set(["a", "b", "c", "d"]);
  const fewer = new Set(["b", "c", "d"]);
  expect([...compareSelection(full, fewer).difference]).toEqual(["a"]);
  const target = new Set(["d", "c", "b"]);
  const preview = compareSelection(full, target);
  expect(preview.ids).toEqual(["a", "d", "c", "b"]);
  expect(preview.difference).toEqual(new Set(["a", "d", "b"]));
  expect(preview.before.get("a")).toBe(1);
  expect(preview.order.has("a")).toBe(false);
  expect(preview.before.get("c")).toBe(3);
  expect(preview.order.get("c")).toBe(2);
  expect(preview.reordered.get("d")).toBe(4);
  expect(preview.reordered.has("c")).toBe(false);
  const back = compareSelection(target, full);
  expect(back.before.has("a")).toBe(false);
  expect(back.order.get("a")).toBe(1);
  expect(back.ids).toEqual([...full]);
  expect(back.reordered.get("d")).toBe(1);
  expect(back.difference).toEqual(preview.difference);
});
