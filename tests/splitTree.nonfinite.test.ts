import { describe, expect, it } from "vitest";
import { canSplit, DIVIDER_PX, LEAF_MIN_HEIGHT_PX, LEAF_MIN_WIDTH_PX } from "../src/features/terminal/splitTree";

describe("pane split measurements", () => {
  it.each(["row", "column"] as const)("rejects non-finite dimensions for %s and accepts a later valid measurement", (axis) => {
    for (const invalid of [Number.NaN, Infinity, -Infinity]) {
      expect(canSplit({ width: invalid, height: 600 }, axis)).toMatchObject({ ok: false, reason: "width" });
      expect(canSplit({ width: 800, height: invalid }, axis)).toMatchObject({ ok: false, reason: "height" });
    }
    expect(canSplit({ width: 800, height: 600 }, axis)).toEqual({ ok: true });
  });

  it("checks both dimensions at their row and column minimums", () => {
    const row = { width: 2 * LEAF_MIN_WIDTH_PX + DIVIDER_PX, height: LEAF_MIN_HEIGHT_PX };
    expect(canSplit(row, "row")).toEqual({ ok: true });
    expect(canSplit({ ...row, width: row.width - 1 }, "row")).toMatchObject({ ok: false, reason: "width" });
    expect(canSplit({ ...row, height: row.height - 1 }, "row")).toMatchObject({ ok: false, reason: "height" });

    const column = { width: LEAF_MIN_WIDTH_PX, height: 2 * LEAF_MIN_HEIGHT_PX + DIVIDER_PX };
    expect(canSplit(column, "column")).toEqual({ ok: true });
    expect(canSplit({ ...column, width: column.width - 1 }, "column")).toMatchObject({ ok: false, reason: "width" });
    expect(canSplit({ ...column, height: column.height - 1 }, "column")).toMatchObject({ ok: false, reason: "height" });
  });
});
