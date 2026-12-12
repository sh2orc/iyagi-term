import { afterEach, expect, it, vi } from "vitest";
import type { DaemonClient } from "./client";
import { sha256HexAuto } from "./sha256";
import { uploadTextArtifact } from "../missions/artifactUpload";

afterEach(() => vi.unstubAllGlobals());

it("continues artifact upload with the local digest if Web Crypto rejects", async () => {
  const digest = vi.fn(async () => { throw new Error("digest unavailable"); });
  vi.stubGlobal("crypto", { subtle: { digest } });
  const expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  expect(await sha256HexAuto(new TextEncoder().encode("abc"))).toBe(expected);

  const artifactBegin = vi.fn(async () => ({ upload_id: "upload", chunk_bytes: 4096 }));
  const artifactWrite = vi.fn(async () => ({ next_offset: "3" }));
  const artifactCommit = vi.fn(async () => ({ id: "artifact", bytes: "3", sha256: expected, media_type: "text/plain" }));
  const client = { artifactBegin, artifactWrite, artifactCommit } as unknown as DaemonClient;
  await expect(uploadTextArtifact(client, "abc", { requestId: "request" })).resolves.toMatchObject({ sha256: expected });
  expect(artifactBegin).toHaveBeenCalledWith(expect.objectContaining({ sha256: expected }));
  expect(artifactWrite).toHaveBeenCalledOnce();
  expect(artifactCommit).toHaveBeenCalledOnce();
  expect(digest).toHaveBeenCalledTimes(2);
});
