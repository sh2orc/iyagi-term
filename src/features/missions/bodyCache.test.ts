import { beforeEach, expect, it, vi } from "vitest";
import { bytesToBase64 } from "../daemon/base64";
import type { DaemonClient } from "../daemon/client";
import { BODY_CACHE_MAX_BYTES, BODY_CACHE_MAX_ENTRIES, bodyCacheStats, invalidatePendingArtifactReads, readArtifactText, resetBodyCacheForTests } from "./bodyCache";
beforeEach(() => { resetBodyCacheForTests(); });
it("decodes a multibyte character split across artifact pages", async () => {
  const bytes = new TextEncoder().encode("a\uAC00b");
  const client = { artifactRead: async ({ offset }: { offset: string }) => {
    const start = Number(offset), end = Math.min(start + 2, bytes.length);
    return { data_b64: btoa(String.fromCharCode(...bytes.slice(start, end))), next_offset: String(end), complete: end === bytes.length };
  } } satisfies Pick<DaemonClient, "artifactRead">;
  expect(await readArtifactText(client, "unicode", bytes.length)).toBe("a\uAC00b");
});
it("rejects a stalled artifact cursor instead of looping forever", async () => {
  const client = { artifactRead: async () => ({ data_b64: "", next_offset: "0", complete: false }) } satisfies Pick<DaemonClient, "artifactRead">;
  await expect(readArtifactText(client, "stalled", 100)).rejects.toThrow("cursor");
});

it("shares every page between simultaneous views and reuses the completed body", async () => {
  const artifactRead = vi.fn<DaemonClient["artifactRead"]>()
    .mockResolvedValueOnce({ data_b64: btoa("ques"), next_offset: "4", complete: false })
    .mockResolvedValueOnce({ data_b64: btoa("tion"), next_offset: "8", complete: true });
  const client = { artifactRead };
  const banner = readArtifactText(client, "approval", 8);
  const panel = readArtifactText(client, "approval", 8);
  expect(await Promise.all([banner, panel])).toEqual(["question", "question"]);
  expect(await readArtifactText(client, "approval", 8)).toBe("question");
  expect(artifactRead.mock.calls.map(([params]) => params.offset)).toEqual(["0", "4"]);
});

it("lets all waiting views retry from the start after a later page fails", async () => {
  const firstPage = { data_b64: btoa("a"), next_offset: "1", complete: false };
  const failure = new Error("disconnected");
  const artifactRead = vi.fn<DaemonClient["artifactRead"]>()
    .mockResolvedValueOnce(firstPage)
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(firstPage)
    .mockResolvedValueOnce({ data_b64: btoa("b"), next_offset: "2", complete: true });
  const client = { artifactRead };
  const readBoth = () => [readArtifactText(client, "question", 2), readArtifactText(client, "question", 2)];
  const failed = await Promise.allSettled(readBoth());
  for (const result of failed) expect(result).toEqual({ status: "rejected", reason: failure });
  expect(await Promise.all(readBoth())).toEqual(["ab", "ab"]);
  expect(artifactRead.mock.calls.map(([params]) => params.offset)).toEqual(["0", "1", "0", "1"]);
});

it("keeps overlapping and cached reads from different daemon clients independent", async () => {
  const reader = (body: string) => ({
    artifactRead: vi.fn<DaemonClient["artifactRead"]>().mockResolvedValue({
      data_b64: btoa(body), next_offset: String(body.length), complete: true,
    }),
  });
  const first = reader("one");
  const second = reader("two");
  const readBoth = () => Promise.all([first, second].map(client => readArtifactText(client, "same-id", 3)));
  expect(await readBoth()).toEqual(["one", "two"]);
  expect(await readBoth()).toEqual(["one", "two"]);
  expect(first.artifactRead).toHaveBeenCalledTimes(1);
  expect(second.artifactRead).toHaveBeenCalledTimes(1);
});

it("isolates pending reads across reconnects without dropping completed bodies or other clients", async () => {
  const reader = (text: string) => ({
    artifactRead: vi.fn<DaemonClient["artifactRead"]>().mockResolvedValue({
      data_b64: btoa(text), next_offset: String(text.length), complete: true,
    }),
  });
  const first = reader("one");
  const other = reader("two");
  await readArtifactText(first, "saved", 3);
  const old = readArtifactText(first, "active", 3);
  const concurrent = readArtifactText(other, "active", 3);
  invalidatePendingArtifactReads(first);
  const fresh = readArtifactText(first, "active", 3);
  const shared = readArtifactText(other, "active", 3);
  await expect(old).rejects.toThrow("Connection changed");
  expect(await Promise.all([fresh, concurrent, shared])).toEqual(["one", "two", "two"]);
  expect(await readArtifactText(first, "saved", 3)).toBe("one");
  expect(first.artifactRead).toHaveBeenCalledTimes(3);
  expect(other.artifactRead).toHaveBeenCalledTimes(1);
});

it.each(["", "a"])("bounds metadata for repeated visits to small bodies (%j) and keeps recently read entries", async text => {
  const artifactRead = vi.fn<DaemonClient["artifactRead"]>().mockResolvedValue({
    data_b64: btoa(text), next_offset: String(text.length), complete: true,
  });
  const client = { artifactRead };
  const read = (id: number) => readArtifactText(client, String(id), text.length);
  const limit = BODY_CACHE_MAX_ENTRIES;
  for (let id = 0; id < limit; id++) await read(id);
  await read(0);
  await read(limit);
  expect(bodyCacheStats()).toEqual({ entries: limit, bytes: limit * text.length });
  artifactRead.mockClear();
  expect(await read(0)).toBe(text);
  expect(await read(1)).toBe(text);
  expect(artifactRead.mock.calls.map(([params]) => params.artifact_id)).toEqual(["1"]);
});

it("keeps a body at the cache limit when two views open a larger body", async () => {
  // One 4 KiB page. The extra byte in the oversized body starts a new page with 'a'.
  const pageText = "a" + "한".repeat(1365);
  const page = new TextEncoder().encode(pageText);
  const fullPage = bytesToBase64(page);
  const limit = BODY_CACHE_MAX_BYTES;
  const sizes: Record<string, number> = { exact: limit, oversized: limit + 1 };
  const artifactRead = vi.fn<DaemonClient["artifactRead"]>(async ({ artifact_id, offset, max_bytes }) => {
    const start = Number(offset);
    const size = sizes[artifact_id];
    const count = Math.min(max_bytes, page.length, size - start);
    const end = start + count;
    return {
      data_b64: count === page.length ? fullPage : bytesToBase64(page.subarray(0, count)),
      next_offset: String(end),
      complete: end === size,
    };
  });
  const client = { artifactRead };
  const read = (id: string) => readArtifactText(client, id, sizes[id]);
  await read("exact");
  expect(bodyCacheStats()).toEqual({ entries: 1, bytes: limit });

  const [first, second] = await Promise.all([read("oversized"), read("oversized")]);
  expect(first.length).toBe(pageText.length * (limit / page.length) + 1);
  expect(first.endsWith("한a")).toBe(true);
  expect(second).toBe(first);
  expect(bodyCacheStats()).toEqual({ entries: 1, bytes: limit });

  await read("exact");
  const starts = artifactRead.mock.calls.filter(([params]) => params.offset === "0");
  expect(starts.map(([params]) => params.artifact_id)).toEqual(["exact", "oversized"]);
});
