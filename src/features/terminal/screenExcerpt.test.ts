import { expect, it } from "vitest";
import { screenTextBoundary, screenTextTail } from "./screenExcerpt";

it.each(["📦", "👩‍💻", "e\u0301", "한".normalize("NFD")])("화면과 인용 경계에서 %s 한 글자를 쪼개지 않는다", character => {
  const prefix = "a".repeat(479);
  const line = prefix + character + "z";
  expect(screenTextBoundary(line, 480)).toBe(prefix.length);
  expect(screenTextBoundary(line, prefix.length + character.length)).toBe(prefix.length + character.length);
  expect(screenTextTail(line, 2)).toBe(character + "z");
});

it("짧은 줄과 한도에 정확히 맞는 줄을 보존한다", () => {
  expect(screenTextBoundary("Ready", 480)).toBe(5);
  expect(screenTextBoundary("a".repeat(480), 480)).toBe(480);
  expect(screenTextTail("한글", 600)).toBe("한글");
  expect(screenTextTail("한글", 0)).toBe("");
});
