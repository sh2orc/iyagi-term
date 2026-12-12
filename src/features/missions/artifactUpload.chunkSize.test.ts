import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { uploadTextArtifact } from "./artifactUpload";

vi.mock("../daemon/sha256", () => ({ sha256HexAuto: vi.fn(async () => "0".repeat(64)) }));

function clientFor(chunkBytes: number) {
  const artifactBegin = vi.fn(async () => ({ upload_id: "upload", chunk_bytes: chunkBytes }));
  const artifactWrite = vi.fn(async ({ offset, data_b64 }: { offset: string; data_b64: string }) => ({
    next_offset: String(Number(offset) + atob(data_b64).length),
  }));
  const artifactCommit = vi.fn(async () => ({ id: "artifact", bytes: "4", sha256: "0".repeat(64), media_type: "text/plain" }));
  return { client: { artifactBegin, artifactWrite, artifactCommit } as unknown as DaemonClient, artifactWrite, artifactCommit };
}

describe("artifact upload chunk size", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects an invalid chunk size (%s) without writing or committing", async (chunkBytes) => {
      const { client, artifactWrite, artifactCommit } = clientFor(chunkBytes);
      await expect(uploadTextArtifact(client, "test", { requestId: "request" })).rejects.toThrow("Invalid artifact upload chunk size");
      expect(artifactWrite).not.toHaveBeenCalled();
      expect(artifactCommit).not.toHaveBeenCalled();
    },
  );

  it("preserves byte offsets when a valid chunk splits a multibyte character", async () => {
    const { client, artifactWrite, artifactCommit } = clientFor(2);
    await uploadTextArtifact(client, "가a", { requestId: "request" });
    expect(artifactWrite.mock.calls.map(([params]) => params.offset)).toEqual(["0", "2"]);
    expect(artifactWrite.mock.calls.map(([params]) => atob(params.data_b64).length)).toEqual([2, 2]);
    expect(artifactCommit).toHaveBeenCalledOnce();
  });

  it("still commits an empty artifact without writing chunks", async () => {
    const { client, artifactWrite, artifactCommit } = clientFor(0);
    await uploadTextArtifact(client, "", { requestId: "request" });
    expect(artifactWrite).not.toHaveBeenCalled();
    expect(artifactCommit).toHaveBeenCalledOnce();
  });
});
