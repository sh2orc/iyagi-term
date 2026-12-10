/**
 * 큰 검증 로그의 앞부분이 UTF-8 문자 중간에서 잘려도 끝에 깨진 문자(U+FFFD)를 붙이지 않는다.
 * 앞 16 KiB 경계는 한글·✓ 같은 여러 바이트 문자 한가운데 떨어지기 쉽다.
 */

import { expect, it } from "vitest";
import type { ArtifactReadParams } from "../../generated/ArtifactReadParams";
import { readArtifactExcerpt } from "./artifactExcerpt";

it("앞부분 끝의 잘린 문자는 보여 주지 않는다", async () => {
  // 앞 101바이트 = "a" 100개 + "가"의 첫 1바이트
  const body = new TextEncoder().encode("a".repeat(100) + "가" + "z".repeat(200));
  const client = {
    artifactRead: async (params: ArtifactReadParams) => {
      const offset = Number(params.offset);
      const end = Math.min(offset + params.max_bytes, body.byteLength);
      let binary = "";
      for (const byte of body.subarray(offset, end)) binary += String.fromCharCode(byte);
      return { data_b64: btoa(binary), next_offset: String(end), complete: end >= body.byteLength };
    },
  };
  const ref = { id: "log", sha256: "0".repeat(64), bytes: String(body.byteLength), media_type: "text/plain" };
  const excerpt = await readArtifactExcerpt(client, ref, { fullMaxBytes: 150, edgeBytes: 101 });
  expect(excerpt.head).toBe("a".repeat(100));
  expect(excerpt.tail).toBe("z".repeat(101));
});
