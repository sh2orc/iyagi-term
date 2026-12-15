import { expect, it } from "vitest";
import { click } from "./testSupport";

it("click은 누락 요소를 명확히 거절하고 실제 클릭은 그대로 전달한다", () => {
  expect(() => click(null)).toThrow("Cannot click a missing element");

  const button = document.createElement("button");
  let clicks = 0;
  button.addEventListener("click", () => { clicks += 1; });
  click(button);
  expect(clicks).toBe(1);
});
