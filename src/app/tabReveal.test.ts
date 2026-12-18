import { describe, expect, it } from "vitest";
import { revealTabScroll } from "./tabReveal";

describe("tabReveal", () => {
  const bar = (scrollLeft: number, clientWidth = 300) => ({ scrollLeft, clientWidth });
  const tab = (offsetLeft: number, offsetWidth = 100) => ({ offsetLeft, offsetWidth });

  it("보이는 탭은 scrollLeft를 바꾸지 않는다(null)", () => {
    expect(revealTabScroll(bar(0), tab(50))).toBeNull();
    expect(revealTabScroll(bar(100), tab(100))).toBeNull(); // 왼쪽이 창 시작에 정확히 닿음
  });

  it("오른쪽으로 밀려 나간 탭은 오른쪽 끝이 창 안에 들어오게 만다", () => {
    // 창 [0,300], 탭 [280,380] → 목표 scrollLeft = 380-300+6 = 86
    expect(revealTabScroll(bar(0), tab(280))).toBe(86);
  });

  it("왼쪽으로 밀려 나간 탭은 왼쪽 끝에 여백을 두고 맞춘다", () => {
    // 창 [200,500], 탭 [150,250] → 목표 150-6 = 144
    expect(revealTabScroll(bar(200), tab(150))).toBe(144);
  });

  it("왼쪽 정렬이 음수가 되면 0으로 고정한다", () => {
    // 창 [10,310], 탭 [8,108] → 8-6 = 2 (0 아님)
    expect(revealTabScroll(bar(10), tab(8, 100))).toBe(2);
    // 창 [5,305], 탭 [0,100] → -6 → 0
    expect(revealTabScroll(bar(5), tab(0, 100))).toBe(0);
  });

  it.each([176, 180])("표시 폭 180px에 들어가는 %ipx 탭은 양쪽에서 이동해도 한 번에 전부 보인다", (width) => {
    const active = tab(200, width);
    for (const start of [100, 300]) {
      const target = revealTabScroll(bar(start, 180), active)!;
      expect(target).toBeLessThanOrEqual(active.offsetLeft);
      expect(target + 180).toBeGreaterThanOrEqual(active.offsetLeft + width);
      expect(revealTabScroll(bar(target, 180), active)).toBeNull();
    }
  });

  it("탭이 창보다 넓으면 오른쪽 끝을 맞춘다(왼쪽 일부는 계속 가려진다)", () => {
    // 창 [0,300], 탭 [0,400] → 400-300+6 = 106
    expect(revealTabScroll(bar(0), tab(0, 400))).toBe(106);
  });

  it("넓은 활성 탭을 맞춘 뒤 다시 계산해도 좌우로 흔들리지 않는다", () => {
    const wide = tab(0, 400);
    const target = revealTabScroll(bar(0), wide)!;
    expect(revealTabScroll(bar(target), wide)).toBeNull();
    // 긴 탭의 가운데를 보고 있어도 양 끝을 보이려고 위치를 바꾸지 않는다.
    expect(revealTabScroll(bar(50), wide)).toBeNull();
  });

  it("막대의 표시 영역이 없으면 스크롤하지 않는다", () => {
    expect(revealTabScroll(bar(0, 0), tab(100))).toBeNull();
    expect(revealTabScroll(bar(0, -10), tab(100))).toBeNull();
  });
});
