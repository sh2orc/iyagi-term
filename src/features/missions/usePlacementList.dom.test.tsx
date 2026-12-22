import { useRef } from "react";
import { expect, it, vi } from "vitest";
import { click, renderUi } from "./testSupport";
import { placementOpener, placementSteps, usePlacementList, visitPlacementIndex, visitPlacementZone,
  type PlacementPoint } from "./usePlacementList";

const room = (id: string, key: string) => ({ mission: { id }, key });

it("구역별 탐색은 재정렬된 방을 ID로 찾고 구역 배치가 달라지면 이전 순번을 무시한다", () => {
  const a = room("a", "group:Ship");
  const b = room("b", "group:Ship");
  const c = room("c", "repo:/api");
  const d = room("d", "repo:/api");
  const activate = vi.fn();
  let opened: PlacementPoint | undefined;
  function List({ items }: { items: typeof a[] }) {
    const root = useRef<HTMLDivElement>(null);
    const visit = usePlacementList(point => { opened = point; }, items, {
      activate,
      button: index => root.current?.querySelectorAll("button")[index],
    });
    return <div ref={root}>{items.map(({ mission }, index) =>
      <button key={mission.id} onClick={() => visit(index)}>{mission.id}</button>)}</div>;
  }
  const ui = renderUi(<List items={[a, c, b, d]} />);
  try {
    click(ui.container.querySelectorAll("button")[0]);
    const selected = { ...opened!, zoneOnly: true };
    expect(placementSteps(selected)).toEqual({ index: 0, total: 2, previous: undefined, next: 2 });
    expect(visitPlacementIndex(selected, 1)).toBeUndefined();
    const api = visitPlacementZone(selected, c.key)!;
    expect(api.id).toBe("c");
    expect(placementSteps(api).next).toBe(3);
    ui.rerender(<List items={[b, c, a, d]} />);
    expect(visitPlacementZone(api, a.key)).toMatchObject({ id: "a", index: 2, zoneOnly: true });
    // Same first positions and counts, but the later rooms now belong to different zones.
    ui.rerender(<List items={[b, c, d, a]} />);
    activate.mockClear();
    expect(placementOpener(api)).toBeUndefined();
    expect(visitPlacementZone(api, b.key)).toBeUndefined();
    expect(visitPlacementIndex(api, 3)).toBeUndefined();
    expect(activate).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});
