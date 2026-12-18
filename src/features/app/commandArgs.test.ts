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

it("메모·문서에서 붙여 넣은 “…”도 \"…\"처럼 한 인자로 묶는다", () => {
  // 예전에는 --message “fix the build”가 "“fix" · "the" · "build”"로 쪼개져 둥근 따옴표째 실행됐다.
  expect(parseCommandArgs("--message “fix the build” --run")).toEqual(["--message", "fix the build", "--run"]);
  expect(parseCommandArgs("commit -m “wip”")).toEqual(["commit", "-m", "wip"]);
  expect(parseCommandArgs(`“say "hi"”`)).toEqual(['say "hi"']);
  expect(() => parseCommandArgs("test “open")).toThrow("invalid_args");
  // 작은 둥근 따옴표는 낱말 속 아포스트로피(don’t)와 같은 글자라 묶지 않는다.
  expect(parseCommandArgs("don’t stop")).toEqual(["don’t", "stop"]);
});

it("짝이 없는 닫는 둥근 큰따옴표는 거절하고 문자열 안의 문자는 보존한다", () => {
  expect(() => parseCommandArgs("--message fix the build” --run")).toThrow("invalid_args");
  expect(parseCommandArgs(`--message 'fix the build”'`)).toEqual(["--message", "fix the build”"]);
  expect(parseCommandArgs(`["--message", "fix the build”"]`)).toEqual(["--message", "fix the build”"]);
});
