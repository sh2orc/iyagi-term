import { describe, expect, it, vi } from "vitest";
import { readArtifactExcerpt } from "./artifactExcerpt";

const ref = { id: "log", sha256: "hash", bytes: "3", media_type: "text/plain" };

describe("artifact excerpt page consistency", () => {
  it.each([
    { data_b64: btoa("a"), next_offset: "3", complete: false },
    { data_b64: btoa("ab"), next_offset: "3", complete: true },
    { data_b64: btoa("abcd"), next_offset: "4", complete: true },
    { data_b64: "", next_offset: "0", complete: false },
  ])("rejects pages whose cursor does not match the requested bytes", async (page) => {
    const artifactRead = vi.fn(async () => page);
    await expect(readArtifactExcerpt({ artifactRead }, ref)).rejects.toThrow("Artifact cursor");
    expect(artifactRead).toHaveBeenCalledOnce();
  });

  it("rejects an early end instead of displaying an incomplete log", async () => {
    const artifactRead = vi.fn(async () => ({ data_b64: btoa("ab"), next_offset: "2", complete: true }));
    await expect(readArtifactExcerpt({ artifactRead }, ref)).rejects.toThrow("expected length");
  });

  it("keeps valid UTF-8 split across consecutive pages", async () => {
    const bytes = new TextEncoder().encode("가");
    const artifactRead = vi.fn()
      .mockResolvedValueOnce({ data_b64: btoa(String.fromCharCode(bytes[0])), next_offset: "1", complete: false })
      .mockResolvedValueOnce({ data_b64: btoa(String.fromCharCode(...bytes.slice(1))), next_offset: "3", complete: true });
    await expect(readArtifactExcerpt({ artifactRead }, ref)).resolves.toMatchObject({ head: "가" });
    expect(artifactRead.mock.calls.map(([params]) => params.offset)).toEqual(["0", "1"]);
  });
});
