import { expect, it } from "vitest";
import { MAX_SEQUENCE, parseSequence } from "./sequence";

it("matches the daemon's decimal and SQLite integer boundaries", () => {
  expect(parseSequence("00000000000000000000000001")).toBe(1n);
  expect(parseSequence("0009223372036854775807")).toBe(MAX_SEQUENCE);
  expect(parseSequence("0009223372036854775808")).toBeNull();
  expect(parseSequence("18446744073709551615")).toBeNull();
  expect(parseSequence("+1")).toBeNull();
  expect(parseSequence(" 1")).toBeNull();
});
