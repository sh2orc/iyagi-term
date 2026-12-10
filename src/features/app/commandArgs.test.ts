import { expect, it } from "vitest";
import { parseCommandArgs } from "./commandArgs";

it("작은따옴표·둥근 따옴표로 쓴 배열은 엉뚱한 인자로 쪼개지 않고 거절한다", () => {
  // 예전에는 ['--flag', 'x']가 "[--flag," · "x]" 두 인자가 되어 그대로 실행됐다.
  for (const input of ["['--flag', 'x']", "[ 'a']", "[“a”, “b”]", "[‘a’]"]) {
    expect(() => parseCommandArgs(input), input).toThrow("invalid_args");
  }
  // 대괄호로 시작하는 평범한 글자는 그대로 낱말로 나눈다.
  expect(parseCommandArgs("[slow] 'a b'")).toEqual(["[slow]", "a b"]);
  expect(parseCommandArgs(`["a", "b"]`)).toEqual(["a", "b"]);
});
