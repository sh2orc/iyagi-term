import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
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
});

describe("artifact excerpt when the client changes", () => {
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
