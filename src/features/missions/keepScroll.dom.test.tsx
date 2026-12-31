import { useRef } from "react";
import { expect, it } from "vitest";
import { useKeptScroll } from "./keepScroll";
import { renderUi } from "./testSupport";

function Panel({ filled }: { filled: boolean }) {
  const inside = useRef<HTMLSpanElement>(null);
  useKeptScroll(inside, ".fleet-inspector", filled);
  return <aside className="fleet-inspector"><span ref={inside} />{filled && <div />}</aside>;
}

it("내용을 다시 읽는 동안 접혔다 펴져도 읽던 위치로 돌아온다", () => {
  const ui = renderUi(<Panel filled />);
  try {
    const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
    panel.scrollTop = 240;
    ui.rerender(<Panel filled={false} />);
    // 브라우저는 내용이 줄면 스크롤을 맨 위로 당긴다.
    panel.scrollTop = 0;
    ui.rerender(<Panel filled />);
    expect(panel.scrollTop).toBe(240);
    // 그 뒤에 사용자가 옮긴 자리는 건드리지 않는다.
    panel.scrollTop = 60;
    ui.rerender(<Panel filled />);
    expect(panel.scrollTop).toBe(60);
  } finally { ui.unmount(); }
});
