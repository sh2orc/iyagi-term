import { describe, expect, it } from "vitest";
import { formatBytesPerSec, formatGiB } from "./format";

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

describe("formatBytesPerSec", () => {
  it("distinguishes slow transfers from idle and unavailable graph samples", () => {
    expect(formatBytesPerSec(null)).toBe("—");
    expect(formatBytesPerSec(0)).toBe("0 B/s");
    expect(formatBytesPerSec(1 / 4)).toBe("<1 B/s");
    expect(formatBytesPerSec(0.99)).toBe("<1 B/s");
    expect(formatBytesPerSec(1)).toBe("1 B/s");
  });
});

describe("formatGiB", () => {
  it("keeps the existing unit choices", () => {
    expect(formatGiB(null)).toBe("—");
    expect(formatGiB(512)).toBe("512 B");
    expect(formatGiB(3 * KiB)).toBe("3 KiB");
    expect(formatGiB(512 * MiB)).toBe("512 MiB");
    expect(formatGiB(1.3 * GiB)).toBe("1.3 GiB");
    expect(formatGiB(2 * GiB)).toBe("2 GiB");
  });

  // A value that rounds up to 1024 reads as one of the next unit, never "1024 MiB".
  it("promotes values that round up to the next unit", () => {
    expect(formatGiB(1023.6)).toBe("1 KiB");
    expect(formatGiB(1023.96 * KiB)).toBe("1 MiB");
    expect(formatGiB(1023.96 * MiB)).toBe("1 GiB");
    expect(formatBytesPerSec(1023.97 * MiB)).toBe("1 GiB/s");
  });

  it("stays in the smaller unit while the shown value is below 1024", () => {
    expect(formatGiB(1023.4)).toBe("1023 B");
    expect(formatGiB(1023.94 * MiB)).toBe("1023.9 MiB");
  });
});
