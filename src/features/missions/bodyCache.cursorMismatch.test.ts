import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { bodyCacheStats, readArtifactText, resetBodyCacheForTests } from "./bodyCache";

beforeEach(() => { resetBodyCacheForTests(); });

describe("artifact page cursor consistency", () => {
  it.each([
    { data_b64: btoa("a"), next_offset: "3", complete: false },
    { data_b64: btoa("ab"), next_offset: "1", complete: true },
  ])("rejects a cursor that skips or overlaps received bytes and allows retry", async (invalid) => {
    const artifactRead = vi.fn<DaemonClient["artifactRead"]>()
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce({ data_b64: btoa("abc"), next_offset: "3", complete: true });
    const client = { artifactRead };
    await expect(readArtifactText(client, "artifact", 3)).rejects.toThrow("Artifact cursor");
    expect(bodyCacheStats().entries).toBe(0);
    await expect(readArtifactText(client, "artifact", 3)).resolves.toBe("abc");
    expect(artifactRead.mock.calls.map(([params]) => params.offset)).toEqual(["0", "0"]);
  });

  it("accepts an empty completed artifact", async () => {
    const client = { artifactRead: vi.fn(async () => ({ data_b64: "", next_offset: "0", complete: true })) };
    await expect(readArtifactText(client, "empty", 0)).resolves.toBe("");
  });
});
