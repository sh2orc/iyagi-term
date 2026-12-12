import { expect, it, vi } from "vitest";
import { base64ToBytes } from "./base64";

it("rejects malformed terminal output in the Buffer decoder fallback", () => {
  const original = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  Object.defineProperty(Uint8Array, "fromBase64", { configurable: true, value: undefined });
  vi.stubGlobal("atob", undefined);
  try {
    expect(base64ToBytes(" YQ==\n")).toEqual(Uint8Array.of(97));
    expect(base64ToBytes("YWI")).toEqual(Uint8Array.of(97, 98));
    for (const invalid of ["YQ!", "Y", "YQ=", "YQ===", "YQ==AAAA", "YQ-_"]) {
      expect(() => base64ToBytes(invalid)).toThrow();
    }
  } finally {
    if (original) Object.defineProperty(Uint8Array, "fromBase64", original);
    else Reflect.deleteProperty(Uint8Array, "fromBase64");
    vi.unstubAllGlobals();
  }
});
