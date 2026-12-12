import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { bodyCacheStats, readArtifactText, resetBodyCacheForTests } from "./bodyCache";

beforeEach(() => { resetBodyCacheForTests(); });

describe("artifact body length", () => {
  it.each([
    { data_b64: btoa("ab"), next_offset: "2", complete: true },
    { data_b64: btoa("abcd"), next_offset: "4", complete: true },
  ])("rejects a body that differs from its known length and permits retry", async (badPage) => {
    const artifactRead = vi.fn<DaemonClient["artifactRead"]>()
      .mockResolvedValueOnce(badPage)
      .mockResolvedValueOnce({ data_b64: btoa("abc"), next_offset: "3", complete: true });
    const client = { artifactRead };
    await expect(readArtifactText(client, "body", 3)).rejects.toThrow("Artifact length");
    expect(bodyCacheStats().entries).toBe(0);
    await expect(readArtifactText(client, "body", 3)).resolves.toBe("abc");
    expect(artifactRead.mock.calls.map(([params]) => params.offset)).toEqual(["0", "0"]);
  });

  it("still reads to completion when the expected length is unknown", async () => {
    const artifactRead = vi.fn<DaemonClient["artifactRead"]>()
      .mockResolvedValueOnce({ data_b64: btoa("a"), next_offset: "1", complete: false })
      .mockResolvedValueOnce({ data_b64: btoa("bc"), next_offset: "3", complete: true });
    await expect(readArtifactText({ artifactRead }, "unknown", 0)).resolves.toBe("abc");
  });
});
