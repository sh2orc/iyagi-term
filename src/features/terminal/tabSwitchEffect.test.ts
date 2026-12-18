/**
 * 탭 전환 방향 판정(tabSwitchEffect.ts).
 */

import { describe, expect, it } from "vitest";
import { TAB_SWITCH_DURATION_MS, tabSwitchDirection, tabSwitchDirectionForOrder } from "./tabSwitchEffect";

describe("tabSwitchDirection", () => {
  it("오른쪽 탭으로 가면 next", () => {
    expect(tabSwitchDirection(0, 1)).toBe("next");
    expect(tabSwitchDirection(1, 3)).toBe("next");
  });

  it("왼쪽 탭으로 가면 prev", () => {
    expect(tabSwitchDirection(2, 0)).toBe("prev");
    expect(tabSwitchDirection(3, 1)).toBe("prev");
  });

  it("첫 렌더(prevIndex === null)에는 애니메이션을 걸지 않는다", () => {
    expect(tabSwitchDirection(null, 0)).toBeNull();
    expect(tabSwitchDirection(null, 2)).toBeNull();
  });

  it("같은 탭이면 null이다", () => {
    expect(tabSwitchDirection(1, 1)).toBeNull();
  });

  it("대상을 못 찾으면(nextIndex < 0) null이다", () => {
    expect(tabSwitchDirection(0, -1)).toBeNull();
  });
});

describe("TAB_SWITCH_DURATION_MS", () => {
  it("빠릿한 150ms다", () => {
    expect(TAB_SWITCH_DURATION_MS).toBe(150);
  });
});

describe("tabSwitchDirectionForOrder", () => {
  it("프로젝트별로 다시 묶어 활성 탭이 새 그룹으로 대체되면 방향을 추측하지 않는다", () => {
    // a와 c가 같은 프로젝트라 하나로 합쳐져도 사용자는 계속 c의 작업 창을 보고 있다.
    const previous = { activeId: "c", ids: ["a", "b", "c"] };
    expect(tabSwitchDirectionForOrder(previous, "group", ["group", "b"])).toBeNull();
  });

  it("활성 탭을 닫으면 인덱스가 당겨져도 기존 순서의 이웃 방향을 쓴다", () => {
    const previous = { activeId: "b", ids: ["a", "b", "c"] };
    expect(tabSwitchDirectionForOrder(previous, "c", ["a", "c"])).toBe("next");
    expect(tabSwitchDirectionForOrder(previous, "a", ["a", "c"])).toBe("prev");
  });

  it("새 탭은 현재 순서로 판단하고, 같은 탭의 재정렬에는 반응하지 않는다", () => {
    const previous = { activeId: "b", ids: ["a", "b"] };
    expect(tabSwitchDirectionForOrder(previous, "c", ["a", "b", "c"])).toBe("next");
    expect(tabSwitchDirectionForOrder(previous, "b", ["b", "a"])).toBeNull();
    expect(tabSwitchDirectionForOrder(previous, "missing", ["a", "b"])).toBeNull();
    expect(tabSwitchDirectionForOrder(null, "a", ["a"])).toBeNull();
  });
});
