import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { base64ToBytes } from "../daemon/base64";
import { remotePasteImagePort } from "./pasteImage";

describe("remote image paste", () => {
  it("uploads ordered chunks to the selected host and returns its path", async () => {
    const begin = vi.fn(async () => "upload-id");
    const chunk = vi.fn(async (_id: string, _seq: number, _data: string) => undefined);
    const end = vi.fn(async () => "/home/remote/paste.png");
    const client = { hostUploadBegin: begin, hostUploadChunk: chunk, hostUploadEnd: end } as unknown as DaemonClient;
    const bytes = new Uint8Array(32769);
    bytes[0] = 1;
    bytes[32768] = 2;
    await expect(remotePasteImagePort(client).save(bytes, "image/png")).resolves.toBe("/home/remote/paste.png");
    expect(begin).toHaveBeenCalledWith("pasted.png", bytes.length);
    expect(chunk.mock.calls.map(([id, seq, data]) => [id, seq, base64ToBytes(data).length]))
      .toEqual([["upload-id", 0, 32768], ["upload-id", 1, 1]]);
    expect(base64ToBytes(chunk.mock.calls[1][2])[0]).toBe(2);
    expect(end).toHaveBeenCalledWith("upload-id");
  });
});
