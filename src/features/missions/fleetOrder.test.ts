import { describe, expect, it } from "vitest";
import { inPlace, keepPlaces, type KeptPlaces } from "./fleetOrder";

const blocks = ["decision", "active", "finished"];
const row = (id: string, group = "active") => ({ mission: { id }, group });
const fresh = (): KeptPlaces => ({ sort: "updated", place: new Map(), front: 0 });

describe("통합 관제의 자리 지키기", () => {
  it("처음에는 실시간 순서(상태 묶음 → 정렬)를 그대로 쓰고 같은 배열을 돌려준다", () => {
    const at = keepPlaces(fresh(), [row("a"), row("b", "decision"), row("c"), row("d", "finished")], blocks);
    const live = ["b", "a", "c", "d"];
    expect(inPlace(live, at)).toBe(live);
  });

  it("갱신 시각이나 상태 묶음이 바뀌어도 자리를 옮기지 않는다", () => {
    const places = fresh();
    keepPlaces(places, [row("a"), row("b"), row("c")], blocks);
    // c가 갱신돼 정렬의 맨 앞으로 오고, b는 결정이 필요해져 앞 묶음으로 옮겨졌다.
    const at = keepPlaces(places, [row("c"), row("a"), row("b", "decision")], blocks);
    expect(inPlace(["b", "c", "a"], at)).toEqual(["a", "b", "c"]);
    // 필터로 일부만 보여도 서로의 순서는 같다.
    expect(inPlace(["c", "a"], at)).toEqual(["a", "c"]);
  });

  it("새 작업만 맨 앞에 서고, 여럿이면 실시간 순서를 지킨다", () => {
    const places = fresh();
    keepPlaces(places, [row("a"), row("b"), row("c")], blocks);
    const at = keepPlaces(places, [row("n1"), row("c"), row("n2", "decision"), row("a"), row("b")], blocks);
    expect(inPlace(["n2", "n1", "c", "a", "b"], at)).toEqual(["n2", "n1", "a", "b", "c"]);
  });

  it("목록에서 빠졌다 돌아온 작업은 제자리로 온다", () => {
    const places = fresh();
    keepPlaces(places, [row("a"), row("b"), row("c")], blocks);
    keepPlaces(places, [row("a"), row("c")], blocks);
    const at = keepPlaces(places, [row("b"), row("a"), row("c")], blocks);
    expect(inPlace(["b", "a", "c"], at)).toEqual(["a", "b", "c"]);
  });

  it("묶음 밖이라 자리가 없는 작업은 실시간 순서대로 앞에 둔다", () => {
    const at = keepPlaces(fresh(), [row("x", "archived"), row("a"), row("y", "archived")], blocks);
    expect(inPlace(["a", "y", "x"], at)).toEqual(["y", "x", "a"]);
  });
});
