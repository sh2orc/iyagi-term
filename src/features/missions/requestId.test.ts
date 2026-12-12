import { afterEach, describe, expect, it, vi } from "vitest";
import { newRequestId } from "./requestId";
import { uploadTextArtifact } from "./artifactUpload";
import type { DaemonClient } from "../daemon/client";

vi.mock("../daemon/sha256", () => ({ sha256HexAuto: vi.fn(async () => "0".repeat(64)) }));

afterEach(() => vi.unstubAllGlobals());

describe("mission request IDs", () => {
  it("uses the native UUID method when available", () => {
    const randomUUID = vi.fn(() => "01234567-89ab-4cde-8fab-0123456789ab");
    vi.stubGlobal("crypto", { randomUUID });
    expect(newRequestId()).toBe("01234567-89ab-4cde-8fab-0123456789ab");
    expect(randomUUID).toHaveBeenCalledOnce();
  });

  it("uses secure random bytes for a v4 ID when randomUUID is unavailable", async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0xff);
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    const id = newRequestId();
    expect(id).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(getRandomValues).toHaveBeenCalledOnce();

    const artifactBegin = vi.fn(async () => ({ upload_id: "upload", chunk_bytes: 4096 }));
    const artifactWrite = vi.fn(async () => ({ next_offset: "4" }));
    const artifactCommit = vi.fn(async () => ({ id: "artifact", bytes: "4", sha256: "0".repeat(64), media_type: "text/plain" }));
    const client = { artifactBegin, artifactWrite, artifactCommit } as unknown as DaemonClient;
    await uploadTextArtifact(client, "test");
    expect(artifactBegin).toHaveBeenCalledWith(expect.objectContaining({ request_id: id }));
    expect(artifactWrite).toHaveBeenCalledOnce();
    expect(artifactCommit).toHaveBeenCalledOnce();
  });

  it("fails explicitly when secure random bytes are unavailable", () => {
    vi.stubGlobal("crypto", {});
    expect(() => newRequestId()).toThrow("Secure random number generation is unavailable");
  });
});
