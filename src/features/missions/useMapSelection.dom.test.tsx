import { act, useMemo, useState } from "react";
import { expect, it } from "vitest";
import { renderUi } from "./testSupport";
import { useMapSelection } from "./useMapSelection";

let redraw: () => void;

// memo가 참이면 순서가 바뀔 때만 목록을 다시 그린다(상태별·저장소별 보기와 같다).
function List({ ids, selected, memo }: { ids: string[]; selected: string; memo?: boolean }) {
  const ref = useMapSelection(selected);
  const [, setCount] = useState(0);
  redraw = () => setCount(count => count + 1);
  const draw = () => ids.map((id, index) => <button key={id} ref={ref(id, index)}>{id}</button>);
  const kept = useMemo(draw, [ids, ref]);
  return <div className="fleet-cards">{memo ? kept : draw()}</div>;
}

// 목록은 200px만 보이고 작업 하나는 100px이다. 위치는 지금 순서와 스크롤에서 나온다.
function lay(grid: HTMLElement) {
  Object.defineProperties(grid, { clientHeight: { value: 200 }, scrollHeight: { value: 2000 } });
  grid.getBoundingClientRect = () => ({ top: 0, bottom: 200 } as DOMRect);
  for (const button of grid.children) button.getBoundingClientRect = () => {
    const top = [...grid.children].indexOf(button) * 100 - grid.scrollTop;
    return { top, bottom: top + 100 } as DOMRect;
  };
}

it.each([false, true])("다른 작업이 들어오거나 나가서 밀리면 읽던 곳을 지키고, 재정렬로 옮겨지면 따라간다 (메모된 목록 %s)", memo => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const list = (order: string[], selected = "b") => <List ids={order} selected={selected} memo={memo} />;
  const ui = renderUi(list(ids));
  try {
    const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
    lay(grid);
    // 새 작업이 맨 앞에 들어와 한 칸씩 밀려도, 다른 작업이 나가서 당겨져도 스크롤은 그대로다.
    grid.scrollTop = 800;
    ui.rerender(list(["new", ...ids]));
    expect(grid.scrollTop).toBe(800);
    act(() => redraw());
    ui.rerender(list(["new", ...ids.slice(1)]));
    expect(grid.scrollTop).toBe(800);

    // 다시 정렬해 옮겨진 작업은 따라간다.
    ui.rerender(list(["new", "c", "d", "e", "b", "f", "g", "h"]));
    expect(grid.scrollTop).toBe(400);

    // 다른 작업을 고르면 그 작업을 보여 준다.
    grid.scrollTop = 0;
    ui.rerender(list(["new", "c", "d", "e", "b", "f", "g", "h"], "h"));
    expect(grid.scrollTop).toBe(600);
  } finally { ui.unmount(); }
});
