import { afterEach, describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64 } from "./base64";

const every = Uint8Array.from({ length: 256 }, (_, i) => i);
const engine = Uint8Array as unknown as { fromBase64?: unknown };
const proto = Uint8Array.prototype as unknown as { toBase64?: unknown };
// 새 node에는 진짜 내장 코덱이 있다 — 시험마다 바꾼 뒤 원래대로 되돌린다.
const original = { fromBase64: engine.fromBase64, toBase64: proto.toBase64 };

afterEach(() => {
  engine.fromBase64 = original.fromBase64;
  proto.toBase64 = original.toBase64;
});

describe("base64", () => {
  it("내장 코덱이 없는 엔진에서도 Buffer와 같은 결과로 왕복한다", () => {
    engine.fromBase64 = undefined;
    proto.toBase64 = undefined;
    for (let length = 0; length <= 6; length += 1) {
      const bytes = every.subarray(250 - length, 250);
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
      expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    }
    expect(base64ToBytes(bytesToBase64(every))).toEqual(every);
  });

  it("엔진에 내장 코덱이 있으면 그쪽을 쓴다(터미널 출력의 빠른 경로)", () => {
    // node 24에는 없어 가짜로 세운다 — 실제 WebKit·Chromium 결과는 브라우저 검사가 맡는다.
    const fromBase64 = vi.fn((text: string) => new Uint8Array(Buffer.from(text, "base64")));
    const toBase64 = vi.fn(function (this: Uint8Array) { return Buffer.from(this).toString("base64"); });
    engine.fromBase64 = fromBase64;
    proto.toBase64 = toBase64;
    expect(bytesToBase64(every)).toBe(Buffer.from(every).toString("base64"));
    expect(base64ToBytes("AAEC")).toEqual(Uint8Array.of(0, 1, 2));
    expect(toBase64).toHaveBeenCalledTimes(1);
    expect(fromBase64).toHaveBeenCalledWith("AAEC");
  });
});
