import { expect, it } from "vitest";
import { goalWithSteps, moveStep, outlineRequirements, selectedOutline, toggleOutlineStep, validOutline } from "./outline";

const steps = [
  { text: "Inspect", after: [] },
  { text: "Build", after: [1] },
  { text: "Write docs", after: [1] },
  { text: "Review", after: [2, 3] },
];

it("선행 관계를 깨는 이동은 막고 독립 작업은 번호를 다시 매긴다", () => {
  expect(moveStep(steps, 1, 0)).toBeNull();
  const next = moveStep(steps, 1, 2)!;
  expect(next[1].text).toBe("Write docs");
  expect(next[3].after).toEqual([2, 3]);
  expect(moveStep(steps, 1, null)?.[2].after).toEqual([1, 2]);
  expect(goalWithSteps("Keep original\n", [], "en")).toBe("Keep original\n");
});

it("앞으로 향하는 선행 관계, 중복과 비어 있는 항목을 거부한다", () => {
  const valid = { goal: "Ship", requirements: ["Stable"], steps };
  expect(validOutline(valid)).toBe(true);
  expect(validOutline({ ...valid, steps: [{ text: "A", after: [1] }] })).toBe(false);
  expect(validOutline({ ...valid, steps: [...steps, { text: "B", after: [1, 1] }] })).toBe(false);
  expect(validOutline({ ...valid, requirements: [" "] })).toBe(false);
});

it("설정한 검증은 기존 조건에 남기고 새 조건은 사용자 확인으로 생성한다", () => {
  const previous = [
    { key: 1, text: "Test", verificationId: "cmd", human: false },
    { key: 2, text: "Keep", verificationId: "", human: true },
    { key: 4, text: "   ", verificationId: "empty-row", human: false },
  ];
  expect(outlineRequirements(previous, ["Keep", "New"], () => 3)).toEqual([
    previous[1], { key: 3, text: "New", verificationId: "", human: true }, previous[0],
  ]);
});

it("선행 작업 제외와 복구는 관련 경로에만 전파되고 선택 후 번호가 맞는다", () => {
  const omitted = toggleOutlineStep(steps, [], 1);
  expect(omitted).toEqual([1, 3]);
  expect(toggleOutlineStep(steps, omitted, 3)).toEqual([]);
  const before = { goal: "Original", steps: [], requirements: ["Keep"] };
  const proposed = { goal: "Revised", steps: [...steps, { text: "Publish docs", after: [3] }], requirements: ["A", "B"] };
  const result = selectedOutline({
    before, proposed, path: "/repo", source: "AI",
    selection: { keepGoal: true, excludedSteps: omitted, excludedRequirements: [0] },
  });
  expect(result.goal).toBe(before.goal);
  expect(result.steps).toEqual([steps[0], steps[2], { text: "Publish docs", after: [2] }]);
  expect(result.requirements).toEqual(["B"]);
  expect(validOutline(result)).toBe(true);
  expect(proposed.steps[4].after).toEqual([3]);
});

it("원본 유지가 개별 선택에 우선하며 선택을 풀면 기존 제외 상태가 남는다", () => {
  const before = { goal: "Original", steps: [steps[0]], requirements: ["Keep"] };
  const proposed = { goal: "Changed", steps, requirements: ["A", "B"] };
  const proposal = { before, proposed, path: "/repo", source: "AI" };
  const selection = { keepSteps: true, keepRequirements: true, excludedRequirements: [1] };
  expect(selectedOutline({ ...proposal, selection })).toEqual({ ...before, goal: proposed.goal });
  expect(selectedOutline({ ...proposal, selection: { ...selection, keepRequirements: false } }).requirements).toEqual(["A"]);
});
