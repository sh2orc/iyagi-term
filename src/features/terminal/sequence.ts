/** Persist small legacy values as numbers and large values as decimal strings. */
export type SequenceValue = number | string;
/** U64String is restricted to SQLite's signed INTEGER range by the daemon. */
export const MAX_SEQUENCE = (1n << 63n) - 1n;

export function parseSequence(value: unknown): bigint | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  // The daemon accepts leading zeroes and normalizes them. Remove them
  // before applying a length bound so they cannot hide an oversized value.
  const normalized = value.replace(/^0+/, "") || "0";
  if (normalized.length > 19) return null;
  const result = BigInt(normalized);
  return result <= MAX_SEQUENCE ? result : null;
}

export function sequenceValue(value: bigint): SequenceValue {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function maxSequence(a: SequenceValue, b: SequenceValue): SequenceValue {
  const first = parseSequence(a) ?? 0n;
  const second = parseSequence(b) ?? 0n;
  return sequenceValue(first > second ? first : second);
}
