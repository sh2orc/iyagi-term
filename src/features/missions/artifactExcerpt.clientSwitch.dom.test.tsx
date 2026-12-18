import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import type { ArtifactReadResult } from "../../generated/ArtifactReadResult";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { useArtifactExcerpt, type ArtifactExcerptState } from "./artifactExcerpt";

const ref = { id: "log-id", sha256: "hash", bytes: "3", media_type: "text/plain" };
const page = (text: string): ArtifactReadResult => ({ data_b64: btoa(text), next_offset: "3", complete: true });
let root: Root;
let host: HTMLDivElement;
let current: ArtifactExcerptState;

function Probe(): null {
  current = useArtifactExcerpt(ref);
  return null;
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetMissionClientForTests();
  resetTransportFeedForTests();
});

describe("artifact excerpt when the client changes", () => {
  it("retries a failed open log once when the same client reconnects", async () => {
    const artifactRead = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(page("new"));
    setMissionClient({ artifactRead } as unknown as DaemonClient);
    publishTransportStatus({ connected: false, generation: 1 });
    await act(async () => { root.render(<Probe />); });
    expect(current.error).toBe(true);
    await act(async () => { publishTransportStatus({ connected: true, generation: 2 }); });
    expect(current.error).toBe(false);
    expect(current.excerpt?.head).toBe("new");
    await act(async () => {
      publishTransportStatus({ connected: true, generation: 2 });
      publishTransportStatus({ connected: false, generation: 2 });
      publishTransportStatus({ connected: true, generation: 3 });
    });
    expect(artifactRead).toHaveBeenCalledTimes(2);
  });

  it("handles a late failure after recovery without retrying on every healthy check", async () => {
    let fail!: (reason: Error) => void;
    const artifactRead = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockRejectedValue(new Error("still unavailable"));
    setMissionClient({ artifactRead } as unknown as DaemonClient);
    publishTransportStatus({ connected: true, generation: 1 });
    await act(async () => { root.render(<Probe />); });
    await act(async () => { publishTransportStatus({ connected: true, generation: 2 }); });
    expect(artifactRead).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error("timeout")); });
    expect(artifactRead).toHaveBeenCalledTimes(2);
    expect(current.error).toBe(true);
    await act(async () => { publishTransportStatus({ connected: true, generation: 2 }); });
    expect(artifactRead).toHaveBeenCalledTimes(2);
  });

  it("loads after a client becomes available", async () => {
    await act(async () => { root.render(<Probe />); });
    expect(current).toEqual({ excerpt: null, error: true });
    const artifactRead = vi.fn(async () => page("new"));
    await act(async () => { setMissionClient({ artifactRead } as unknown as DaemonClient); });
    expect(artifactRead).toHaveBeenCalledWith(expect.objectContaining({ artifact_id: "log-id" }));
    expect(current.excerpt?.head).toBe("new");
  });

  it("hides the old log while the new client loads", async () => {
    let finish!: (result: ArtifactReadResult) => void;
    setMissionClient({ artifactRead: async () => page("old") } as unknown as DaemonClient);
    await act(async () => { root.render(<Probe />); });
    expect(current.excerpt?.head).toBe("old");
    const artifactRead = vi.fn(() => new Promise<ArtifactReadResult>((resolve) => { finish = resolve; }));
    await act(async () => { setMissionClient({ artifactRead } as unknown as DaemonClient); });
    expect(current).toEqual({ excerpt: null, error: false });
    await act(async () => { finish(page("new")); });
    expect(current.excerpt?.head).toBe("new");
  });

  it("ignores a late response from the old client", async () => {
    let finish!: (result: ArtifactReadResult) => void;
    setMissionClient({ artifactRead: () => new Promise<ArtifactReadResult>((resolve) => { finish = resolve; }) } as unknown as DaemonClient);
    await act(async () => { root.render(<Probe />); });
    await act(async () => { setMissionClient({ artifactRead: async () => page("new") } as unknown as DaemonClient); });
    expect(current.excerpt?.head).toBe("new");
    await act(async () => { finish(page("old")); });
    expect(current.excerpt?.head).toBe("new");
  });
});
